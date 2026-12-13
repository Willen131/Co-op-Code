import type { SkillDetailPayload } from "@coop-code/contracts";
import { msg, useGT, useMessages } from "gt-react";
import {
  EyeIcon,
  FileTextIcon,
  FolderOpenIcon,
  MoreHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SkillDetailPane, type SkillRowItem } from "./SkillDetailPane";
import type { ThreadDetailsUsageInput } from "./ThreadDetailsUsage";

type SkillStatusFilter = "all" | "enabled" | "disabled";

function skillKey(skill: SkillRowItem): string {
  return skill.path || skill.name;
}

function isSkillDetailPayload(value: unknown): value is SkillDetailPayload {
  return Boolean(
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "rawContent" in value &&
    "bodyMarkdown" in value,
  );
}

function formatSkillDate(updatedAtMs?: number): string {
  if (!updatedAtMs) return "";
  try {
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(
      new Date(updatedAtMs),
    );
  } catch {
    return "";
  }
}

function formatSubtitle(skill: SkillRowItem): string {
  const scopeLabel = skill.scope ? skill.scope.charAt(0).toUpperCase() + skill.scope.slice(1) : "";
  const desc = skill.shortDescription || skill.description || "";
  if (scopeLabel && desc) return `${scopeLabel} · ${desc}`;
  return scopeLabel || desc;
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
  const [filter, setFilter] = useState<SkillStatusFilter>("all");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [detail, setDetail] = useState<SkillDetailPayload | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<SkillRowItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const task = useRef(false);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTop = useRef(0);
  const activeDetailKey = useRef<string | null>(null);

  const refresh = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
    reportDefect: false,
  });

  const readOnly: readonly SkillRowItem[] = (skills || []).map((skill) => ({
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
            if (current) setRows(Array.isArray(result) ? result : null);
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

  // oxlint-disable-next-line coop/no-unreasoned-state-sync -- Restore list scroll position after popping back from the detail pane.
  useEffect(() => {
    if (selectedKey === null && listScrollRef.current) {
      listScrollRef.current.scrollTop = savedScrollTop.current;
    }
  }, [selectedKey]);

  const selectedSkill = selectedKey
    ? ((rows || []).find((row) => skillKey(row) === selectedKey) ?? null)
    : null;

  function openDetail(skill: SkillRowItem) {
    savedScrollTop.current = listScrollRef.current?.scrollTop ?? 0;
    const key = skillKey(skill);
    activeDetailKey.current = key;
    setSelectedKey(key);
    setDetail(null);
    setPendingDelete(null);
    const manageSkills = bridge?.manageSkills;
    if (!manageSkills || !environmentId || !cwd) {
      setDetailLoading(false);
      return;
    }
    setDetailLoading(true);
    void manageSkills({
      environmentId,
      cwd,
      provider: providerInstanceId ?? null,
      action: "detail",
      skill,
    })
      .then(
        (result) => {
          if (activeDetailKey.current === key) {
            setDetail(isSkillDetailPayload(result) ? result : null);
          }
        },
        () => {
          if (activeDetailKey.current === key) setDetail(null);
        },
      )
      .finally(() => {
        if (activeDetailKey.current === key) setDetailLoading(false);
      });
  }

  function closeDetail() {
    activeDetailKey.current = null;
    setSelectedKey(null);
    setDetail(null);
    setDetailLoading(false);
  }

  function revealSkill(skill: SkillRowItem) {
    if (!bridge?.manageSkills || !environmentId || !cwd) return;
    void bridge.manageSkills({
      environmentId,
      cwd,
      provider: providerInstanceId ?? null,
      action: "reveal",
      skill,
    });
  }

  async function change(skill: SkillRowItem, action: "enable" | "disable" | "trash") {
    const manageSkills = bridge?.manageSkills;
    if (task.current || !manageSkills || !environmentId || !cwd) return;
    task.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    const updateSkill = async () => {
      const requestBase = { environmentId, cwd, provider: providerInstanceId ?? null };
      const changed = await manageSkills({ ...requestBase, action, skill });
      if (!changed) return;
      const candidates = (rows || []).filter((row) => row.path !== skill.path);
      if (action !== "trash") {
        candidates.push({ ...skill, enabled: action === "enable" });
      }
      const nextRows = await manageSkills({ ...requestBase, action: "list", skills: candidates });
      setRows(Array.isArray(nextRows) ? nextRows : candidates);
      if (activeDetailKey.current === skillKey(skill)) {
        if (action === "trash") {
          closeDetail();
        } else {
          setDetail((prev) => (prev ? { ...prev, enabled: action === "enable" } : prev));
        }
      }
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
  const shown = (rows || []).filter((skill) => {
    if (filter === "enabled" && !skill.enabled) return false;
    if (filter === "disabled" && skill.enabled) return false;
    if (!term) return true;
    return [skill.name, skill.shortDescription, skill.description, skill.scope].some((value) =>
      value?.toLowerCase().includes(term),
    );
  });

  function renderRow(skill: SkillRowItem) {
    const subtitle = formatSubtitle(skill);
    const dateText = formatSkillDate(skill.updatedAtMs);
    const canReveal = Boolean(bridge?.manageSkills && environmentId && cwd && skill.path);

    return (
      <li
        key={skillKey(skill)}
        onClick={() => openDetail(skill)}
        className="flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 transition-colors duration-120 hover:bg-sidebar-row-hover"
      >
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-hairline bg-subcard">
          <FileTextIcon className="size-4 text-muted-foreground" />
        </div>

        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium text-foreground">{skill.name}</div>
          {subtitle ? (
            <p className="mt-0.5 truncate text-xs text-muted-foreground">{subtitle}</p>
          ) : null}
        </div>

        <div
          className="flex shrink-0 items-center gap-2.5"
          onClick={(event) => event.stopPropagation()}
        >
          {dateText ? (
            <span className="text-xs text-muted-foreground tabular-nums">{dateText}</span>
          ) : null}

          {skill.manageable ? (
            <button
              type="button"
              role="switch"
              aria-label={skill.name}
              aria-checked={skill.enabled}
              disabled={busy || !skill.canToggle}
              aria-description={
                skill.canToggle
                  ? skill.enabled
                    ? gt("Enabled")
                    : gt("Disabled")
                  : gt("Controlled by the agent configuration")
              }
              className={
                skill.enabled
                  ? "rounded-full bg-switch-on p-0.5 transition-colors duration-150 disabled:opacity-45 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  : "rounded-full bg-track-hover p-0.5 inset-ring inset-ring-hairline transition-colors duration-150 disabled:opacity-45 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              }
              style={{ width: 34, height: 20 }}
              onClick={() => void change(skill, skill.enabled ? "disable" : "enable")}
            >
              <span
                className="block rounded-full bg-white shadow-float-pill transition-transform motion-reduce:transition-none"
                style={{
                  width: 16,
                  height: 16,
                  transform: skill.enabled ? "translateX(14px)" : undefined,
                }}
              />
            </button>
          ) : (
            <span className="px-1.5 text-xs text-muted-foreground">{gt("Read only")}</span>
          )}

          <Menu>
            <MenuTrigger
              render={
                <button
                  type="button"
                  aria-label={gt("More actions for {name}", { name: skill.name })}
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-120 hover:bg-track-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
                />
              }
            >
              <MoreHorizontalIcon className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end" width="content">
              <MenuItem onClick={() => openDetail(skill)}>
                <EyeIcon className="size-3.5" />
                <span>{gt("View details")}</span>
              </MenuItem>
              {canReveal ? (
                <MenuItem onClick={() => revealSkill(skill)}>
                  <FolderOpenIcon className="size-3.5" />
                  <span>{gt("Show in folder")}</span>
                </MenuItem>
              ) : null}
              {skill.manageable ? (
                <MenuItem
                  variant="destructive"
                  disabled={busy}
                  onClick={() => setPendingDelete(skill)}
                >
                  <Trash2Icon className="size-3.5" />
                  <span>{gt("Delete skill")}</span>
                </MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
        </div>
      </li>
    );
  }

  function renderGroup(enabled: boolean) {
    const matching = shown.filter((skill) => skill.enabled === enabled);
    if (!matching.length) return null;
    return (
      <section className="mb-3 last:mb-0">
        <h3 className="flex items-center gap-2 px-3 py-2 text-xs font-medium text-muted-foreground">
          <span>{enabled ? gt("Enabled") : gt("Disabled")}</span>
          <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-tray px-1.5 py-0.5 text-xs font-medium text-muted-foreground tabular-nums">
            {matching.length}
          </span>
        </h3>
        <ul className="space-y-0.5">{matching.map(renderRow)}</ul>
      </section>
    );
  }

  const filterOptions: ReadonlyArray<{ readonly id: SkillStatusFilter; readonly label: string }> = [
    { id: "all", label: gt("All") },
    { id: "enabled", label: gt("Enabled") },
    { id: "disabled", label: gt("Disabled") },
  ];

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-2xl">
        {selectedSkill ? (
          <>
            <DialogTitle className="sr-only">{selectedSkill.name}</DialogTitle>
            <SkillDetailPane
              skill={selectedSkill}
              detail={detail}
              loading={detailLoading}
              busy={busy}
              onBack={closeDetail}
              onToggle={() =>
                void change(selectedSkill, selectedSkill.enabled ? "disable" : "enable")
              }
              onReveal={
                bridge?.manageSkills && environmentId && cwd && selectedSkill.path
                  ? () => revealSkill(selectedSkill)
                  : undefined
              }
              onDelete={
                selectedSkill.manageable ? () => void change(selectedSkill, "trash") : undefined
              }
            />
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{gt("Skills")}</DialogTitle>
              <DialogDescription>{providerInstanceId || gt("Current thread")}</DialogDescription>

              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.currentTarget.value)}
                  className="h-8 min-w-0 flex-1 rounded-lg border border-hairline bg-subcard px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-border-strong focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 focus-visible:outline-none"
                  placeholder={gt("Search skills")}
                  aria-label={gt("Search skills")}
                />
                <ToggleGroup
                  aria-label={gt("Skills")}
                  className="shrink-0"
                  value={[filter]}
                  onValueChange={(next) => {
                    const value = filterOptions.find((option) => option.id === next[0]);
                    if (value) setFilter(value.id);
                  }}
                >
                  {filterOptions.map((option) => (
                    <Toggle key={option.id} value={option.id}>
                      {option.label}
                    </Toggle>
                  ))}
                </ToggleGroup>
              </div>

              {pendingDelete ? (
                <div className="mt-2 flex items-center justify-between gap-3 rounded-xl bg-destructive/8 px-3 py-2 text-xs inset-ring inset-ring-destructive/24">
                  <span className="truncate text-foreground">
                    {gt("Move {name} to trash?", { name: pendingDelete.name })}
                  </span>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setPendingDelete(null)}
                      className="rounded-full px-2.5 py-1 text-muted-foreground transition-colors duration-120 hover:bg-track-hover hover:text-foreground"
                    >
                      {gt("Cancel")}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        const target = pendingDelete;
                        setPendingDelete(null);
                        void change(target, "trash");
                      }}
                      className="rounded-full bg-destructive px-3 py-1 font-medium text-white transition-colors duration-120 hover:bg-destructive/90 disabled:opacity-45"
                    >
                      {gt("Delete")}
                    </button>
                  </div>
                </div>
              ) : null}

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
              ref={listScrollRef}
              className="overflow-y-auto overscroll-contain px-4 pb-5"
              style={{ maxHeight: "min(58vh, 620px)" }}
            >
              {shown.length ? renderGroup(true) : null}
              {shown.length ? renderGroup(false) : null}
              {!shown.length ? (
                <p className="rounded-xl bg-tray px-3 py-6 text-center text-sm text-muted-foreground">
                  {rows === null
                    ? gt("Loading skills…")
                    : term || filter !== "all"
                      ? gt("No matching skills")
                      : gt("No skills in this thread")}
                </p>
              ) : null}
            </div>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}
