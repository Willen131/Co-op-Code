import type { SkillDetailPayload } from "@coop-code/contracts";
import { useGT } from "gt-react";
import {
  ArrowLeftIcon,
  CheckIcon,
  Code2Icon,
  CopyIcon,
  EyeIcon,
  FolderOpenIcon,
  InfoIcon,
  MoreHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { Fragment, useRef, useState } from "react";

import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import {
  parseInlineTokens,
  parseSkillMarkdownBlocks,
  type SkillMarkdownBlock,
} from "./skillMarkdown.logic";

export interface SkillRowItem {
  readonly name: string;
  readonly path?: string | undefined;
  readonly description?: string | undefined;
  readonly shortDescription?: string | undefined;
  readonly enabled: boolean;
  readonly scope?: string | undefined;
  readonly manageable?: boolean | undefined;
  readonly canToggle?: boolean | undefined;
  readonly updatedAtMs?: number | undefined;
}

export interface SkillDetailPaneProps {
  readonly skill: SkillRowItem;
  readonly detail: SkillDetailPayload | null;
  readonly loading: boolean;
  readonly busy: boolean;
  readonly onBack: () => void;
  readonly onToggle: () => void;
  readonly onReveal?: (() => void) | undefined;
  readonly onDelete?: (() => void) | undefined;
}

function createKeyMaker() {
  const counts = new Map<string, number>();
  return (seed: string) => {
    const next = (counts.get(seed) ?? 0) + 1;
    counts.set(seed, next);
    return `${seed}:${next}`;
  };
}

function renderInline(text: string) {
  const nextKey = createKeyMaker();
  return parseInlineTokens(text).map((token) => {
    switch (token.type) {
      case "code":
        return (
          <code
            key={nextKey(`code:${token.text}`)}
            className="rounded px-1.5 py-0.5 font-mono text-xs"
            style={{ background: "#2b1f1f", color: "#ef9a92", fontSize: "12.5px" }}
          >
            {token.text}
          </code>
        );
      case "bold":
        return (
          <strong key={nextKey(`bold:${token.text}`)} className="font-semibold text-foreground">
            {token.text}
          </strong>
        );
      case "italic":
        return (
          <em key={nextKey(`italic:${token.text}`)} className="italic">
            {token.text}
          </em>
        );
      case "link":
        return (
          <a
            key={nextKey(`link:${token.href}:${token.label}`)}
            href={token.href}
            target="_blank"
            rel="noopener noreferrer"
            className="underline underline-offset-2 hover:opacity-90"
            style={{ color: "#7ab3ff" }}
          >
            {token.label}
          </a>
        );
      default:
        return <Fragment key={nextKey(`text:${token.text}`)}>{token.text}</Fragment>;
    }
  });
}

function SkillMarkdownBlockView({ block }: { readonly block: SkillMarkdownBlock }) {
  switch (block.type) {
    case "heading": {
      if (block.level === 1) {
        return (
          <h1 className="mt-4 mb-2 text-base font-semibold tracking-tight text-foreground first:mt-0">
            {renderInline(block.text)}
          </h1>
        );
      }
      if (block.level === 2) {
        return (
          <h2 className="mt-4 mb-1.5 text-sm font-semibold text-foreground first:mt-0">
            {renderInline(block.text)}
          </h2>
        );
      }
      return (
        <h3 className="mt-3 mb-1 text-sm font-medium text-foreground first:mt-0">
          {renderInline(block.text)}
        </h3>
      );
    }
    case "code":
      return (
        <div
          className="my-2.5 overflow-hidden rounded-lg border border-border/60"
          style={{ background: "#121210" }}
        >
          {block.language ? (
            <div className="border-b border-border/60 px-3 py-1 font-mono text-xs text-muted-foreground">
              {block.language}
            </div>
          ) : null}
          <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed text-foreground/90">
            <code>{block.content}</code>
          </pre>
        </div>
      );
    case "list": {
      const nextKey = createKeyMaker();
      const Tag = block.ordered ? "ol" : "ul";
      return (
        <Tag
          className={
            block.ordered
              ? "my-2 list-decimal space-y-1 pl-5 text-sm leading-relaxed text-foreground/85"
              : "my-2 list-disc space-y-1 pl-5 text-sm leading-relaxed text-foreground/85"
          }
        >
          {block.items.map((item) => (
            <li key={nextKey(`li:${item}`)}>{renderInline(item)}</li>
          ))}
        </Tag>
      );
    }
    case "blockquote": {
      const nextKey = createKeyMaker();
      return (
        <blockquote className="my-2.5 border-l-2 border-border pl-3 text-sm text-muted-foreground">
          {block.lines.map((line) => (
            <p key={nextKey(`bq:${line}`)} className="leading-relaxed">
              {renderInline(line)}
            </p>
          ))}
        </blockquote>
      );
    }
    case "hr":
      return <hr className="my-3 border-border/70" />;
    case "paragraph":
      return (
        <p className="my-2 text-sm leading-relaxed text-foreground/85">
          {renderInline(block.text)}
        </p>
      );
  }
}

function blockSeed(block: SkillMarkdownBlock): string {
  switch (block.type) {
    case "heading":
      return `h${block.level}:${block.text}`;
    case "code":
      return `code:${block.language}:${block.content.slice(0, 32)}`;
    case "list":
      return `list:${block.ordered ? "ol" : "ul"}:${block.items[0] ?? ""}`;
    case "blockquote":
      return `bq:${block.lines[0] ?? ""}`;
    case "hr":
      return "hr";
    case "paragraph":
      return `p:${block.text.slice(0, 32)}`;
  }
}

export function SkillDetailPane({
  skill,
  detail,
  loading,
  busy,
  onBack,
  onToggle,
  onReveal,
  onDelete,
}: SkillDetailPaneProps) {
  const gt = useGT();
  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  const [infoOpen, setInfoOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const enabled = detail?.enabled ?? skill.enabled;
  const description = detail?.description || skill.description || skill.shortDescription || "";
  const locationPath = detail?.skillDirPath || skill.path || "";
  const bundledFiles = detail?.bundledFiles ?? [];
  const blocks = detail ? parseSkillMarkdownBlocks(detail.bodyMarkdown) : [];
  const nextBlockKey = createKeyMaker();

  function handleCopySource() {
    if (!detail?.rawContent || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(detail.rawContent).then(() => {
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 1800);
    });
  }

  return (
    <div className="flex flex-col gap-3 px-6 py-5">
      <div className="flex items-center">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <ArrowLeftIcon className="size-3.5" />
          <span>{gt("Your skills")}</span>
        </button>
      </div>

      <div className="relative flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="truncate text-lg font-semibold tracking-tight text-foreground">
            {skill.name}
          </h2>
          <button
            type="button"
            aria-label={gt("Skill information")}
            aria-expanded={infoOpen}
            onClick={() => setInfoOpen((prev) => !prev)}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <InfoIcon className="size-4" />
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {skill.manageable ? (
            <button
              type="button"
              role="switch"
              aria-label={skill.name}
              aria-checked={enabled}
              disabled={busy || !skill.canToggle}
              onClick={onToggle}
              className="rounded-full p-0.5 disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              style={{
                width: 34,
                height: 20,
                background: enabled ? "#4f8ff7" : "#4a4946",
              }}
            >
              <span
                className="block rounded-full bg-white transition-transform motion-reduce:transition-none"
                style={{
                  width: 16,
                  height: 16,
                  transform: enabled ? "translateX(14px)" : undefined,
                }}
              />
            </button>
          ) : null}

          {onReveal || (onDelete && skill.manageable) ? (
            <Menu>
              <MenuTrigger
                render={
                  <button
                    type="button"
                    aria-label={gt("More skill actions")}
                    className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  />
                }
              >
                <MoreHorizontalIcon className="size-4" />
              </MenuTrigger>
              <MenuPopup align="end" width="content">
                {onReveal ? (
                  <MenuItem onClick={onReveal}>
                    <FolderOpenIcon className="size-3.5" />
                    <span>{gt("Show in folder")}</span>
                  </MenuItem>
                ) : null}
                {onDelete && skill.manageable ? (
                  <MenuItem
                    variant="destructive"
                    disabled={busy}
                    onClick={() => setConfirmDelete(true)}
                  >
                    <Trash2Icon className="size-3.5" />
                    <span>{gt("Delete skill")}</span>
                  </MenuItem>
                ) : null}
              </MenuPopup>
            </Menu>
          ) : null}
        </div>
      </div>

      {infoOpen ? (
        <div
          className="rounded-xl border border-border/70 p-3 text-xs text-muted-foreground"
          style={{ background: "#201f1d" }}
        >
          <div className="space-y-2">
            <div>
              <div className="font-medium text-muted-foreground">{gt("Location")}</div>
              <div className="mt-0.5 break-all font-mono text-xs text-foreground">
                {locationPath || gt("Unknown path")}
              </div>
            </div>
            <div>
              <div className="font-medium text-muted-foreground">{gt("Bundled files")}</div>
              {bundledFiles.length > 0 ? (
                <ul className="mt-1 max-h-28 space-y-0.5 overflow-y-auto font-mono text-xs text-foreground/85">
                  {bundledFiles.map((file) => (
                    <li key={file} className="truncate">
                      {file}
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="mt-0.5 text-muted-foreground">{gt("No bundled files")}</div>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {confirmDelete && onDelete ? (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs">
          <span className="text-foreground">{gt("Move this skill to trash?")}</span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setConfirmDelete(false)}
              className="rounded-md px-2 py-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              {gt("Cancel")}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setConfirmDelete(false);
                onDelete();
              }}
              className="rounded-md bg-destructive/80 px-2.5 py-1 font-medium text-white hover:bg-destructive disabled:opacity-50"
            >
              {gt("Delete")}
            </button>
          </div>
        </div>
      ) : null}

      {description ? (
        <p className="text-sm leading-relaxed text-muted-foreground">{description}</p>
      ) : null}

      <div
        className="relative flex flex-col overflow-hidden rounded-xl border border-border/70"
        style={{ background: "#191918" }}
      >
        {detail ? (
          <div className="absolute top-2.5 right-2.5 z-10 flex items-center gap-1.5">
            {viewMode === "source" ? (
              <button
                type="button"
                onClick={handleCopySource}
                aria-label={copied ? gt("Copied") : gt("Copy source")}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-border/70 px-2 text-xs text-muted-foreground transition-colors hover:text-foreground"
                style={{ background: "rgba(37, 36, 33, 0.9)" }}
              >
                {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
                <span>{copied ? gt("Copied") : gt("Copy")}</span>
              </button>
            ) : null}
            <div
              className="flex items-center rounded-lg border border-border/70 p-0.5"
              style={{ background: "rgba(37, 36, 33, 0.9)" }}
            >
              <button
                type="button"
                aria-label={gt("Preview")}
                aria-pressed={viewMode === "preview"}
                onClick={() => setViewMode("preview")}
                className={
                  viewMode === "preview"
                    ? "inline-flex size-6 items-center justify-center rounded-md bg-accent text-foreground"
                    : "inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:text-foreground"
                }
              >
                <EyeIcon className="size-3.5" />
              </button>
              <button
                type="button"
                aria-label={gt("Source")}
                aria-pressed={viewMode === "source"}
                onClick={() => setViewMode("source")}
                className={
                  viewMode === "source"
                    ? "inline-flex size-6 items-center justify-center rounded-md bg-accent text-foreground"
                    : "inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:text-foreground"
                }
              >
                <Code2Icon className="size-3.5" />
              </button>
            </div>
          </div>
        ) : null}

        <div
          className="overflow-y-auto overscroll-contain p-4 pr-20"
          style={{ maxHeight: "min(46vh, 460px)" }}
        >
          {loading ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              {gt("Loading skill details…")}
            </p>
          ) : detail ? (
            viewMode === "preview" ? (
              blocks.length > 0 ? (
                <div>
                  {blocks.map((block) => (
                    <SkillMarkdownBlockView key={nextBlockKey(blockSeed(block))} block={block} />
                  ))}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {gt("This skill file has no body content.")}
                </p>
              )
            ) : (
              <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground/85">
                {detail.rawContent}
              </pre>
            )
          ) : (
            <div className="space-y-2 py-4 text-xs text-muted-foreground">
              <p>{gt("Local SKILL.md preview is unavailable in this environment.")}</p>
              {locationPath ? (
                <p className="break-all font-mono text-xs text-foreground/75">{locationPath}</p>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
