import type {
  ThreadStructure,
  ThreadStructureVisibleTurnItem,
} from "@coop-code/client-runtime/state/shell";
import { contextConnectors, contextOutputs, contextSpace } from "./threadDetailsContext.logic";
import { BookOpenIcon, FileTextIcon, PlugIcon } from "lucide-react";
import type {
  EnvironmentId,
  ProviderInstanceId,
  ScopedThreadRef,
  ServerProvider,
  ServerProviderSkill,
  ThreadId,
  UsageLimitSourceSnapshots,
} from "@coop-code/contracts";
import type { ContextWindowSnapshot } from "@coop-code/client-runtime/state/context-window";
import { msg, useGT, useMessages } from "gt-react";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";

import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { useRightPanelStore } from "../../rightPanelStore";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { ThreadDetailsControl } from "./ThreadDetailsControl";

export interface ThreadDetailsUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly environmentId?: EnvironmentId | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly projection?: ThreadStructure | null | undefined;
  readonly turnItems?: ReadonlyArray<ThreadStructureVisibleTurnItem> | undefined;
  readonly modelConfig?: { readonly maxContextTokens?: number | undefined } | null | undefined;
  readonly skills?: ReadonlyArray<ServerProviderSkill> | undefined;
  readonly onCompactContext?: (() => void) | undefined;
  readonly compactDisabled?: boolean | undefined;
  readonly threadRef?: ScopedThreadRef | null | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly gitCwd?: string | null | undefined;
  readonly onOpenFile?: ((relativePath: string) => void) | undefined;
}

interface ContextSegment {
  readonly id: string;
  readonly label: string;
  readonly tokens: number;
  readonly color: string;
}

function contextTrack(segments: readonly ContextSegment[], capacity: number): string | undefined {
  const visible = segments.filter((segment) => segment.tokens > 0);
  const span = Math.max(
    capacity,
    visible.reduce((total, segment) => total + segment.tokens, 0),
  );
  const stops: string[] = [];
  let end = 0;
  for (const [index, segment] of visible.entries()) {
    const next = visible[index + 1];
    end += (segment.tokens / span) * 100;
    const blend = next
      ? Math.min(0.35, (segment.tokens / span) * 20, (next.tokens / span) * 20)
      : 0;
    stops.push(`${segment.color} ${end - blend}%`);
    if (next) stops.push(`${next.color} ${end + blend}%`);
  }
  return stops.length > 1 ? `linear-gradient(to right, ${stops.join(", ")})` : visible[0]?.color;
}

export const ContextSkillLaunch = createContext<(() => void) | null>(null);

interface SkillRowItem {
  readonly name: string;
  readonly path?: string | undefined;
  readonly description?: string | undefined;
  readonly shortDescription?: string | undefined;
  readonly enabled: boolean;
  readonly scope?: string | undefined;
  readonly manageable?: boolean | undefined;
  readonly canToggle?: boolean | undefined;
}

export function ContextSkillManager({
  details,
  close,
}: {
  readonly details: ThreadDetailsUsageInput;
  readonly close: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { skills, environmentId, providerInstanceId, gitCwd, workspaceRoot } = details;
  const cwd = gitCwd || workspaceRoot || "";
  const bridge = window.desktopBridge;
  const [managedRows, setRows] = useState<readonly SkillRowItem[] | null>();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const task = useRef(false);
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
    reportDefect: false,
  });

  const readOnly: SkillRowItem[] = (skills || []).map((skill) => ({
    name: skill.name,
    path: skill.path,
    description: skill.description,
    shortDescription: skill.shortDescription,
    scope: skill.scope,
    enabled: (skill as { enabled?: boolean }).enabled !== false,
  }));
  const rows =
    !bridge?.manageSkills || !environmentId || !cwd || managedRows === null
      ? readOnly
      : (managedRows ?? null);

  // oxlint-disable-next-line coop/no-unreasoned-state-sync -- Read skill file state from the desktop host while its dialog is mounted.
  useEffect(() => {
    let current = true;
    if (bridge?.manageSkills && cwd && environmentId) {
      bridge
        .manageSkills({
          environmentId,
          cwd,
          provider: providerInstanceId ?? null,
          action: "list",
          skills,
        })
        .then(
          (result) => {
            if (current) {
              setRows(Array.isArray(result) ? result : null);
            }
          },
          (failure: unknown) => {
            if (current) {
              setRows(null);
              setError(failure instanceof Error ? failure.message : String(failure));
            }
          },
        );
    }
    return () => {
      current = false;
    };
  }, [bridge, environmentId, cwd, providerInstanceId, skills]);

  async function change(skill: SkillRowItem, action: "enable" | "disable" | "trash") {
    const manageSkills = bridge?.manageSkills;
    if (task.current || !manageSkills || !environmentId || !cwd) return;
    task.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    const updateSkill = async () => {
      const requestBase = {
        environmentId,
        cwd,
        provider: providerInstanceId ?? null,
      };
      const changed = await manageSkills({ ...requestBase, action, skill });
      if (!changed) return;
      const candidates = (rows || []).filter((row) => row.path !== skill.path);
      if (action !== "trash") {
        candidates.push({ ...skill, enabled: action === "enable" });
      }
      const nextRows = await manageSkills({
        ...requestBase,
        action: "list",
        skills: candidates,
      });
      setRows(Array.isArray(nextRows) ? nextRows : candidates);
      const result =
        providerInstanceId &&
        (await refresh({
          environmentId,
          input: { instanceId: providerInstanceId, cwd, fresh: true },
        }));
      setNotice(
        result && result._tag === "Success"
          ? msg("Skills updated. Start a new thread to reload them.")
          : msg("Skill files updated. Start a new thread to reload them."),
      );
    };
    return updateSkill()
      .catch((failure: unknown) => {
        setError(
          failure instanceof Error && failure.message
            ? failure.message
            : gt("Could not update the skill."),
        );
      })
      .finally(() => {
        task.current = false;
        setBusy(false);
      });
  }

  const term = query.trim().toLowerCase();
  const shown = (rows || []).filter((skill) =>
    [skill.name, skill.shortDescription, skill.description].some((value) =>
      value?.toLowerCase().includes(term),
    ),
  );

  function renderRow(skill: SkillRowItem) {
    const state = skill.enabled ? gt("Enabled") : gt("Disabled");
    return (
      <li key={skill.path || skill.name} className="flex items-center gap-3 py-3">
        <div className="min-w-0 flex-1">
          <div className="break-words text-sm font-medium">{skill.name}</div>
          <p className="mt-0.5 break-words text-xs text-muted-foreground">
            {skill.shortDescription || skill.description}
          </p>
        </div>
        <span
          className={
            skill.enabled
              ? "shrink-0 rounded-md bg-success/15 px-2 py-1 text-xs font-semibold text-success"
              : "shrink-0 rounded-md bg-muted px-2 py-1 text-xs font-medium text-muted-foreground"
          }
        >
          {state}
        </span>
        {skill.manageable ? (
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              role="switch"
              aria-label={skill.name}
              aria-checked={skill.enabled}
              disabled={busy || !skill.canToggle}
              className="rounded-full p-0.5 disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              style={{
                width: 34,
                height: 20,
                background: skill.enabled ? "#15803d" : "#626976",
              }}
              aria-description={
                skill.canToggle ? state : gt("Controlled by the agent configuration")
              }
              onClick={() => change(skill, skill.enabled ? "disable" : "enable")}
            >
              <span
                className="block rounded-full bg-white transition-transform motion-reduce:transition-none"
                style={{
                  width: 16,
                  height: 16,
                  transform: skill.enabled ? "translateX(14px)" : undefined,
                }}
              />
            </button>
            <button
              type="button"
              disabled={busy}
              className="rounded-md px-2 py-1 text-xs text-destructive-foreground hover:bg-destructive/15 disabled:opacity-50"
              aria-label={gt("Delete {name}", { name: skill.name })}
              onClick={() => change(skill, "trash")}
            >
              {gt("Delete")}
            </button>
          </div>
        ) : (
          <span className="shrink-0 px-2 text-xs text-muted-foreground">{gt("Read only")}</span>
        )}
      </li>
    );
  }

  function renderGroup(enabled: boolean) {
    const matching = shown.filter((skill) => skill.enabled === enabled);
    if (!matching.length) return null;
    return (
      <section>
        <h3 className="border-b border-border py-2 text-sm font-semibold">
          {enabled ? gt("Enabled") : gt("Disabled")}
          <span className="ml-2 text-xs font-normal text-muted-foreground">{matching.length}</span>
        </h3>
        <ul className="divide-y divide-border/65">{matching.map(renderRow)}</ul>
      </section>
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{gt("Manage skills")}</DialogTitle>
          <DialogDescription>{providerInstanceId || gt("Current thread")}</DialogDescription>
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            className="mt-2 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            placeholder={gt("Search skills")}
            aria-label={gt("Search skills")}
          />
          {error ? (
            <p role="alert" className="text-xs text-destructive-foreground">
              {error}
            </p>
          ) : null}
          {notice ? (
            <p role="status" className="text-xs text-muted-foreground">
              {messages(notice)}
            </p>
          ) : null}
        </DialogHeader>
        <div
          className="overflow-y-auto overscroll-contain px-6 pb-5"
          style={{ maxHeight: "min(58vh, 620px)" }}
        >
          {shown.length ? renderGroup(true) : null}
          {shown.length ? renderGroup(false) : null}
          {!shown.length ? (
            <p className="py-4 text-sm text-muted-foreground">
              {rows === null
                ? gt("Loading skills…")
                : term
                  ? gt("No matching skills")
                  : gt("No skills in this thread")}
            </p>
          ) : null}
        </div>
      </DialogPopup>
    </Dialog>
  );
}

/** The thread's context window breakdown and session output file list. */
export function ThreadDetailsContext({
  usage,
  details,
}: {
  readonly usage: ContextWindowSnapshot | null;
  readonly details?: ThreadDetailsUsageInput;
}) {
  const gt = useGT();
  const launchSkills = useContext(ContextSkillLaunch);
  const d = details;
  const formatTokens = (value: number) =>
    value >= 1e6
      ? `${(value / 1e6).toFixed(value % 1e6 === 0 ? 0 : 1)}M`
      : value >= 1e3
        ? `${(value / 1e3).toFixed(1).replace(/\.0$/, "")}k`
        : String(Math.round(value));

  const maxTokens = usage?.maxTokens ?? d?.modelConfig?.maxContextTokens ?? 0;
  const used = usage?.usedTokens;
  const compactAt =
    usage?.compactsAutomatically === false ? null : (usage?.autoCompactThreshold ?? null);
  const totalUsed = used ?? 0;
  const space = contextSpace(totalUsed, maxTokens, compactAt);
  const usedPct = maxTokens ? Math.min(100, Math.round((100 * totalUsed) / maxTokens)) : 0;
  const formatPct = (value: number) =>
    maxTokens ? ((100 * value) / maxTokens).toFixed(1) + "%" : "–";
  const rows: ContextSegment[] =
    used == null
      ? []
      : [
          { id: "used", label: gt("Used"), tokens: used, color: "#3b82f6" },
          ...(space.buffer > 0
            ? [
                {
                  id: "buffer",
                  label: gt("Auto-compaction buffer"),
                  tokens: space.buffer,
                  color: "#737373",
                },
              ]
            : []),
          ...(maxTokens > 0
            ? [
                {
                  id: "free",
                  label: gt("Free space"),
                  tokens: space.free,
                  color: "rgba(156,163,175,0.16)",
                },
              ]
            : []),
        ];
  const lastTurnUsage = [
    { label: gt("Input"), tokens: usage?.lastInputTokens },
    { label: gt("Cached input"), tokens: usage?.lastCachedInputTokens },
    { label: gt("Output"), tokens: usage?.lastOutputTokens },
    { label: gt("Reasoning"), tokens: usage?.lastReasoningOutputTokens },
  ].filter((row) => row.tokens != null);
  // oxlint-disable-next-line coop/no-manual-memo -- Keep file indexing tied to quiet projection arrays as the context usage changes.
  const outputs = useMemo(
    () => contextOutputs(d?.turnItems, d?.projection?.messages),
    [d?.turnItems, d?.projection?.messages],
  );
  // oxlint-disable-next-line coop/no-manual-memo -- Connector history is independent of live usage changes.
  const connectors = useMemo(() => contextConnectors(d?.turnItems), [d?.turnItems]);

  const openOutputFile = (file: { name: string; fullPath: string }) => {
    let targetPath = file.fullPath;
    const root = (d?.workspaceRoot ?? d?.gitCwd ?? "").replace(/\\/g, "/");
    if (root && targetPath.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
      targetPath = targetPath.slice(root.length + 1);
    }
    if (d?.threadRef) {
      useRightPanelStore.getState().openFile(d.threadRef, targetPath);
    } else {
      d?.onOpenFile?.(targetPath);
    }
  };

  return (
    <>
      <ThreadDetailsSection
        headingId="thread-details-context-heading"
        title={gt("Context")}
        showHeading
        data-thread-details-context=""
      >
        <div className="flex flex-col gap-2.5 px-2.5 pt-0.5 pb-1 text-xs">
          <div className="flex items-baseline justify-between">
            <span className="text-sm font-semibold text-foreground">
              {used == null || !maxTokens ? "–" : gt("{percent}% used", { percent: usedPct })}
            </span>
            <span className="text-xs tabular-nums text-muted-foreground">
              {used == null ? "–" : formatTokens(used)} /{" "}
              {maxTokens ? formatTokens(maxTokens) : "–"}
            </span>
          </div>
          <div
            aria-hidden
            className="w-full overflow-hidden rounded-full bg-muted-foreground/20"
            style={{ height: 5, background: contextTrack(rows, maxTokens) }}
          />
          <div className="mt-0.5 flex flex-col gap-0.5">
            {rows.map((row) => (
              <div
                key={row.id}
                aria-label={gt("{label}: {count} tokens ({percent})", {
                  label: row.label,
                  count: row.tokens,
                  percent: formatPct(row.tokens),
                })}
                className="flex min-h-6 items-center justify-between gap-2"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className="size-2.5 shrink-0"
                    style={{
                      borderRadius: 3.5,
                      backgroundColor: row.color,
                    }}
                  />
                  <span className="truncate text-muted-foreground">{row.label}</span>
                </div>
                <div className="flex shrink-0 items-center gap-3 tabular-nums">
                  <span className="text-muted-foreground">{formatTokens(row.tokens)}</span>
                  <span className="w-11 text-right font-medium text-foreground/90">
                    {formatPct(row.tokens)}
                  </span>
                </div>
              </div>
            ))}
          </div>
          {lastTurnUsage.length > 0 ? (
            <div className="grid gap-1 border-t border-border/60 pt-2">
              <span className="font-medium">{gt("Last turn")}</span>
              <dl className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-muted-foreground">
                {lastTurnUsage.map(({ label, tokens }) => (
                  <div key={label} className="flex min-w-0 justify-between gap-1">
                    <dt className="truncate">{label}</dt>
                    <dd className="shrink-0 tabular-nums">{formatTokens(tokens ?? 0)}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ) : null}
          {compactAt != null && used != null ? (
            <span className="text-muted-foreground">
              {gt("{count} tokens until auto-compaction", {
                count: formatTokens(Math.max(0, compactAt - used)),
              })}
            </span>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            {launchSkills && (
              <button
                type="button"
                className="inline-flex items-center gap-1.5 rounded-md py-1 text-start hover:text-foreground disabled:opacity-50"
                onClick={launchSkills}
              >
                <BookOpenIcon aria-hidden className="size-3.5 text-muted-foreground" />
                {gt("Skills")}
              </button>
            )}
            <button
              type="button"
              disabled={!d?.onCompactContext || Boolean(d?.compactDisabled)}
              onClick={() => d?.onCompactContext?.()}
              className="rounded-md bg-secondary/80 px-2.5 py-1 text-xs font-medium text-secondary-foreground transition-colors hover:bg-secondary active:scale-[0.98] disabled:opacity-40 cursor-pointer"
            >
              {gt("Compact thread")}
            </button>
          </div>
        </div>
      </ThreadDetailsSection>
      {connectors.length > 0 && (
        <ThreadDetailsSection
          headingId="thread-details-connectors-heading"
          title={gt("Connectors")}
          data-thread-details-connectors=""
        >
          <ul
            aria-label={gt("Connectors used in this thread")}
            className="max-h-40 overflow-y-auto px-2.5"
          >
            {connectors.map((source) => (
              <li key={source.key} className="flex min-h-8 items-center gap-2 text-sm">
                <PlugIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 wrap-anywhere">{source.name}</span>
              </li>
            ))}
          </ul>
        </ThreadDetailsSection>
      )}
      {outputs.length > 0 ? (
        <ThreadDetailsSection
          headingId="thread-details-outputs-heading"
          title={gt("Output")}
          showHeading
          data-thread-details-outputs=""
        >
          <div className="flex flex-col gap-0.5 px-1">
            {outputs.slice(0, 12).map((file) => (
              <Tooltip key={file.fullPath}>
                <TooltipTrigger
                  render={
                    <ThreadDetailsControl type="button" onClick={() => openOutputFile(file)} />
                  }
                >
                  <FileTextIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{file.name}</span>
                </TooltipTrigger>
                <TooltipPopup>{file.fullPath}</TooltipPopup>
              </Tooltip>
            ))}
          </div>
        </ThreadDetailsSection>
      ) : null}
    </>
  );
}
