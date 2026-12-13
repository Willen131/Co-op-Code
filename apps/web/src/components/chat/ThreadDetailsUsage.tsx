import type {
  ThreadStructure,
  ThreadStructureVisibleTurnItem,
} from "@coop-code/client-runtime/state/shell";
import {
  contextConnectors,
  deriveContextOutputGroups,
  formatAutoCompactThresholdSourceLabel,
  resolveThreadContextBudget,
  resolveThreadPresetMaxContextTokens,
  type ContextOutputFile,
} from "./threadDetailsContext.logic";
import { BookOpenIcon, ChevronRightIcon, FileTextIcon, PlugIcon } from "lucide-react";
import type {
  EnvironmentId,
  ProviderInstanceId,
  ScopedThreadRef,
  ServerProvider,
  ServerProviderSkill,
  ThreadId,
  UsageLimitSourceSnapshots,
} from "@coop-code/contracts";
import type {
  ContextWindowSnapshot,
  PostCompactionPendingContext,
} from "@coop-code/client-runtime/state/context-window";
import { useGT, useMessages } from "gt-react";
import { createContext, useContext, useMemo, useState } from "react";

import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { useRightPanelStore } from "../../rightPanelStore";
import { computeContextUsagePill, ContextUsageMiniPill } from "./ContextUsageMiniPill";
import { InspectorSection } from "./InspectorSection";
import { ThreadDetailsControl } from "./ThreadDetailsControl";

export interface ThreadDetailsUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly postCompactionPending?: PostCompactionPendingContext | null | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly projection?: ThreadStructure | null | undefined;
  readonly turnItems?: ReadonlyArray<ThreadStructureVisibleTurnItem> | undefined;
  readonly modelConfig?:
    | {
        readonly maxContextTokens?: number | undefined;
        readonly autoCompactThreshold?: number | undefined;
      }
    | null
    | undefined;
  readonly skills?: ReadonlyArray<ServerProviderSkill> | undefined;
  readonly threadTags?: ReadonlyArray<string> | undefined;
  readonly presetMaxContextTokens?: number | null | undefined;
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

const DEFAULT_OUTPUT_LIMIT = 8;

function OutputFileRow({
  file,
  onOpen,
}: {
  readonly file: ContextOutputFile;
  readonly onOpen: (file: ContextOutputFile) => void;
}) {
  const gt = useGT();
  const additions = file.additions;
  const deletions = file.deletions;
  const hasLineCounts =
    (additions !== null && additions > 0) || (deletions !== null && deletions > 0);
  const tooltipContent = (
    <div className="flex flex-col gap-0.5">
      <span>{file.displayPath}</span>
      {file.relativePath === null && file.fullPath !== file.displayPath ? (
        <span className="text-2xs text-text-muted">{file.fullPath}</span>
      ) : null}
    </div>
  );

  if (file.deleted) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <div className="flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2.5 text-left text-xs text-muted-foreground opacity-75" />
          }
        >
          <FileTextIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
            <span className="truncate line-through">{file.name}</span>
            {file.directoryLabel ? (
              <span className="truncate text-2xs font-normal text-text-muted">
                {file.directoryLabel}
              </span>
            ) : null}
          </span>
          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
            {gt("Deleted")}
          </span>
        </TooltipTrigger>
        <TooltipPopup>{tooltipContent}</TooltipPopup>
      </Tooltip>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger render={<ThreadDetailsControl type="button" onClick={() => onOpen(file)} />}>
        <FileTextIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
          <span className="truncate">{file.name}</span>
          {file.directoryLabel ? (
            <span className="truncate text-2xs font-normal text-text-muted">
              {file.directoryLabel}
            </span>
          ) : null}
        </span>
        {hasLineCounts ? (
          <span className="flex shrink-0 items-center gap-1 font-mono text-2xs tabular-nums">
            {additions !== null && additions > 0 ? (
              <span className="text-diff-addition-foreground">{`+${additions}`}</span>
            ) : null}
            {deletions !== null && deletions > 0 ? (
              <span className="text-diff-deletion-foreground">{`-${deletions}`}</span>
            ) : null}
          </span>
        ) : null}
      </TooltipTrigger>
      <TooltipPopup>{tooltipContent}</TooltipPopup>
    </Tooltip>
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
  const messages = useMessages();
  const launchSkills = useContext(ContextSkillLaunch);
  const d = details;
  const formatTokens = (value: number) =>
    value >= 1e6
      ? `${(value / 1e6).toFixed(value % 1e6 === 0 ? 0 : 1)}M`
      : value >= 1e3
        ? `${(value / 1e3).toFixed(1).replace(/\.0$/, "")}k`
        : String(Math.round(value));

  const pendingCompaction = usage === null ? (d?.postCompactionPending ?? null) : null;
  const modelMaxTokens =
    usage?.maxTokens ?? pendingCompaction?.maxTokens ?? d?.modelConfig?.maxContextTokens ?? 0;
  const used = usage?.usedTokens;
  const rawCompactAt =
    usage != null
      ? usage.compactsAutomatically === false
        ? null
        : (usage.autoCompactThreshold ?? d?.modelConfig?.autoCompactThreshold ?? null)
      : pendingCompaction != null
        ? pendingCompaction.compactsAutomatically === false
          ? null
          : (pendingCompaction.autoCompactThreshold ?? d?.modelConfig?.autoCompactThreshold ?? null)
        : (d?.modelConfig?.autoCompactThreshold ?? null);
  const rawCompactSource =
    usage?.autoCompactThreshold != null
      ? usage.autoCompactThresholdSource
      : pendingCompaction?.autoCompactThreshold != null
        ? pendingCompaction.autoCompactThresholdSource
        : d?.modelConfig?.autoCompactThreshold != null
          ? ("override" as const)
          : null;
  const presetMaxContextTokens =
    d?.presetMaxContextTokens ?? resolveThreadPresetMaxContextTokens(d?.threadTags);
  const budget = resolveThreadContextBudget({
    usedTokens: used,
    modelMaxTokens,
    presetMaxContextTokens,
    autoCompactThreshold: rawCompactAt,
    autoCompactThresholdSource: rawCompactAt !== null ? rawCompactSource : null,
  });
  const maxTokens = budget.effectiveMaxTokens;
  const compactAt = budget.effectiveCompactAt;
  const compactBudget = budget.compactBudgetTokens;
  const compactUsedPct = budget.compactUsedPercent;
  const autoCompactSourceLabel = formatAutoCompactThresholdSourceLabel(
    budget.autoCompactThresholdSource,
    messages,
  );
  const space = budget.space;
  const formatPct = (value: number) =>
    maxTokens ? Math.min(100, (100 * value) / maxTokens).toFixed(1) + "%" : "–";
  const rows: ContextSegment[] =
    used == null
      ? []
      : [
          {
            id: "used",
            label: gt("Used"),
            tokens: used,
            color: computeContextUsagePill(used, compactBudget).fillColor,
          },
          ...(space.buffer > 0
            ? [
                {
                  id: "buffer",
                  label: gt("Auto-compaction buffer"),
                  tokens: space.buffer,
                  color: "var(--text-faint)",
                },
              ]
            : []),
          ...(maxTokens > 0
            ? [
                {
                  id: "free",
                  label: gt("Free space"),
                  tokens: space.free,
                  color: "var(--bg-track)",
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
  const [showAllChanged, setShowAllChanged] = useState(false);
  const [showAllReferenced, setShowAllReferenced] = useState(false);
  // oxlint-disable-next-line coop/no-manual-memo -- Keep file indexing tied to quiet projection arrays as the context usage changes.
  const outputGroups = useMemo(
    () =>
      deriveContextOutputGroups({
        checkpoints: d?.projection?.checkpoints,
        runs: d?.projection?.runs,
        turnItems: d?.turnItems,
        messages: d?.projection?.messages,
        workspaceRoot: d?.workspaceRoot ?? d?.gitCwd ?? null,
      }),
    [
      d?.projection?.checkpoints,
      d?.projection?.runs,
      d?.turnItems,
      d?.projection?.messages,
      d?.workspaceRoot,
      d?.gitCwd,
    ],
  );
  // oxlint-disable-next-line coop/no-manual-memo -- Connector history is independent of live usage changes.
  const connectors = useMemo(() => contextConnectors(d?.turnItems), [d?.turnItems]);

  const openOutputFile = (file: ContextOutputFile) => {
    if (file.deleted) return;
    const targetPath = file.relativePath ?? file.fullPath;
    if (d?.threadRef) {
      useRightPanelStore.getState().openFile(d.threadRef, targetPath);
    } else {
      d?.onOpenFile?.(targetPath);
    }
  };

  return (
    <>
      <InspectorSection
        id="context"
        headingId="thread-details-context-heading"
        title={gt("Context")}
        data-thread-details-context=""
        collapsedSummary={
          used == null && pendingCompaction != null ? (
            <Tooltip>
              <TooltipTrigger render={<span className="inline-flex shrink-0 items-center gap-2" />}>
                <span className="text-xs text-text-muted">{gt("Compacted")}</span>
              </TooltipTrigger>
              <TooltipPopup side="top">
                <div className="flex flex-col gap-0.5 text-2xs tabular-nums">
                  <span>{gt("Context usage updates after the next reply.")}</span>
                  {compactAt != null ? (
                    <span className="text-text-muted">
                      {autoCompactSourceLabel !== null
                        ? gt("Auto-compact at {compactAt} ({source}) · Model max {max}", {
                            compactAt: formatTokens(compactAt),
                            source: autoCompactSourceLabel,
                            max: formatTokens(maxTokens),
                          })
                        : gt("Auto-compact at {compactAt} · Model max {max}", {
                            compactAt: formatTokens(compactAt),
                            max: formatTokens(maxTokens),
                          })}
                    </span>
                  ) : maxTokens > 0 ? (
                    <span className="text-text-muted">
                      {gt("Limit {max}", { max: formatTokens(maxTokens) })}
                    </span>
                  ) : null}
                </div>
              </TooltipPopup>
            </Tooltip>
          ) : (
            <ContextUsageMiniPill
              usedTokens={used}
              maxTokens={compactBudget}
              {...(used != null && compactBudget
                ? {
                    tooltipLabel:
                      compactAt != null
                        ? autoCompactSourceLabel !== null
                          ? gt(
                              "{used} / {compactAt} (auto-compact, {source}) · Model max {modelMax}",
                              {
                                used: formatTokens(used),
                                compactAt: formatTokens(compactAt),
                                source: autoCompactSourceLabel,
                                modelMax: formatTokens(maxTokens),
                              },
                            )
                          : gt("{used} / {compactAt} (auto-compact) · Model max {modelMax}", {
                              used: formatTokens(used),
                              compactAt: formatTokens(compactAt),
                              modelMax: formatTokens(maxTokens),
                            })
                        : gt("{used} / {max} ({percent}%)", {
                            used: formatTokens(used),
                            max: formatTokens(maxTokens),
                            percent: compactUsedPct,
                          }),
                  }
                : {})}
            />
          )
        }
      >
        <div className="flex flex-col gap-2.5 px-1 pt-0.5 text-xs">
          <div className="flex items-baseline justify-between">
            <span className="text-sm font-semibold tabular-nums text-text-primary">
              {used == null
                ? pendingCompaction != null
                  ? gt("Compacted")
                  : "–"
                : !compactBudget
                  ? formatTokens(used)
                  : gt("{percent}% used", { percent: compactUsedPct })}
            </span>
            <span className="text-xs tabular-nums text-text-muted">
              {!compactBudget
                ? used == null
                  ? pendingCompaction != null
                    ? gt("Compacted")
                    : "–"
                  : gt("Used")
                : `${used == null ? (pendingCompaction != null ? gt("Compacted") : "–") : formatTokens(used)} / ${formatTokens(compactBudget)}`}
            </span>
          </div>
          <div
            aria-hidden
            className="h-1.5 w-full overflow-hidden rounded-full bg-track"
            style={{ background: contextTrack(rows, maxTokens) }}
          />
          {used == null && pendingCompaction != null ? (
            <span className="text-2xs text-text-muted">
              {gt("Context usage updates after the next reply.")}
            </span>
          ) : null}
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
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: row.color }}
                  />
                  <span className="truncate text-text-muted">{row.label}</span>
                </div>
                <div className="flex shrink-0 items-center gap-3 tabular-nums">
                  <span className="text-text-muted">{formatTokens(row.tokens)}</span>
                  <span className="w-11 text-right font-medium text-text-primary">
                    {formatPct(row.tokens)}
                  </span>
                </div>
              </div>
            ))}
          </div>
          {compactAt != null ? (
            <span className="text-2xs tabular-nums text-muted-foreground">
              {autoCompactSourceLabel !== null
                ? gt("Auto-compact at {compactAt} ({source}) · Model max {max}", {
                    compactAt: formatTokens(compactAt),
                    source: autoCompactSourceLabel,
                    max: formatTokens(maxTokens),
                  })
                : gt("Auto-compact at {compactAt} · Model max {max}", {
                    compactAt: formatTokens(compactAt),
                    max: formatTokens(maxTokens),
                  })}
            </span>
          ) : null}
          {budget.usesPresetCap && budget.presetCap !== null ? (
            <span className="text-2xs tabular-nums text-muted-foreground">
              {budget.modelMaxTokens > 0
                ? gt("Preset cap {presetCap} · Model window {modelWindow}", {
                    presetCap: formatTokens(budget.presetCap),
                    modelWindow: formatTokens(budget.modelMaxTokens),
                  })
                : gt("Preset cap {presetCap}", {
                    presetCap: formatTokens(budget.presetCap),
                  })}
            </span>
          ) : null}
          {lastTurnUsage.length > 0 ? (
            <div className="grid gap-1 border-t border-hairline pt-2">
              <span className="font-medium text-text-primary">{gt("Last turn")}</span>
              <dl className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-text-muted">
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
            <span className="tabular-nums text-text-muted">
              {gt("{count} tokens until auto-compaction", {
                count: formatTokens(Math.max(0, compactAt - used)),
              })}
            </span>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            {launchSkills && (
              <button
                type="button"
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full px-2 py-1 text-start text-text-secondary transition-colors hover:bg-track hover:text-text-primary disabled:opacity-50"
                onClick={launchSkills}
              >
                <BookOpenIcon aria-hidden className="size-3.5 text-text-muted" />
                {gt("Skills")}
              </button>
            )}
            <button
              type="button"
              disabled={!d?.onCompactContext || Boolean(d?.compactDisabled)}
              onClick={() => d?.onCompactContext?.()}
              className="cursor-pointer rounded-full bg-track px-2.5 py-1 text-xs font-medium text-text-primary transition-colors hover:bg-track-hover active:scale-98 disabled:opacity-40"
            >
              {gt("Compact thread")}
            </button>
          </div>
        </div>
      </InspectorSection>
      {connectors.length > 0 && (
        <InspectorSection
          id="connectors"
          headingId="thread-details-connectors-heading"
          title={gt("Connectors")}
          data-thread-details-connectors=""
          collapsedSummary={
            <span className="text-xs text-muted-foreground">
              {gt("{count} connected", { count: connectors.length })}
            </span>
          }
        >
          <ul
            aria-label={gt("Connectors used in this thread")}
            className="max-h-40 overflow-y-auto px-1"
          >
            {connectors.map((source) => (
              <li key={source.key} className="flex min-h-8 items-center gap-2 text-sm">
                <PlugIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 wrap-anywhere">{source.name}</span>
              </li>
            ))}
          </ul>
        </InspectorSection>
      )}
      {outputGroups.totalCount > 0 ? (
        <InspectorSection
          id="outputs"
          headingId="thread-details-outputs-heading"
          title={gt("Output")}
          data-thread-details-outputs=""
          collapsedSummary={
            <span className="text-xs text-muted-foreground tabular-nums">
              {outputGroups.changed.length > 0
                ? gt("{count} modified", { count: outputGroups.changed.length })
                : gt("{count} files", { count: outputGroups.totalCount })}
            </span>
          }
        >
          <div className="flex flex-col gap-1">
            {outputGroups.changed.length > 0 ? (
              <div className="flex flex-col gap-0.5">
                <div
                  className={
                    showAllChanged
                      ? "flex max-h-64 flex-col gap-0.5 overflow-y-auto"
                      : "flex flex-col gap-0.5"
                  }
                >
                  {(showAllChanged
                    ? outputGroups.changed
                    : outputGroups.changed.slice(0, DEFAULT_OUTPUT_LIMIT)
                  ).map((file) => (
                    <OutputFileRow key={file.key} file={file} onOpen={openOutputFile} />
                  ))}
                </div>
                {outputGroups.changed.length > DEFAULT_OUTPUT_LIMIT ? (
                  <ThreadDetailsControl
                    type="button"
                    tone="muted"
                    aria-expanded={showAllChanged}
                    onClick={() => setShowAllChanged((prev) => !prev)}
                  >
                    {showAllChanged
                      ? gt("Show less")
                      : gt("Show all ({count})", { count: outputGroups.changed.length })}
                  </ThreadDetailsControl>
                ) : null}
                {outputGroups.hasTruncatedCheckpoints ? (
                  <span className="px-2.5 pt-0.5 text-2xs text-text-muted">
                    {gt("Large checkpoints list only the first files.")}
                  </span>
                ) : null}
              </div>
            ) : null}
            {outputGroups.referenced.length > 0 ? (
              outputGroups.changed.length > 0 ? (
                <details className="group/ref mt-0.5 border-t border-hairline pt-1.5">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-lg px-2 py-1 text-xs font-medium text-muted-foreground select-none hover:bg-track hover:text-text-primary [&::-webkit-details-marker]:hidden">
                    <span className="flex items-center gap-1.5">
                      <ChevronRightIcon
                        aria-hidden
                        className="size-3.5 shrink-0 transition-transform duration-150 group-open/ref:rotate-90"
                      />
                      <span>{gt("Referenced")}</span>
                    </span>
                    <span className="text-2xs tabular-nums">{outputGroups.referenced.length}</span>
                  </summary>
                  <div className="mt-1 flex max-h-64 flex-col gap-0.5 overflow-y-auto">
                    {outputGroups.referenced.map((file) => (
                      <OutputFileRow key={file.key} file={file} onOpen={openOutputFile} />
                    ))}
                  </div>
                </details>
              ) : (
                <div className="flex flex-col gap-0.5">
                  <div
                    className={
                      showAllReferenced
                        ? "flex max-h-64 flex-col gap-0.5 overflow-y-auto"
                        : "flex flex-col gap-0.5"
                    }
                  >
                    {(showAllReferenced
                      ? outputGroups.referenced
                      : outputGroups.referenced.slice(0, DEFAULT_OUTPUT_LIMIT)
                    ).map((file) => (
                      <OutputFileRow key={file.key} file={file} onOpen={openOutputFile} />
                    ))}
                  </div>
                  {outputGroups.referenced.length > DEFAULT_OUTPUT_LIMIT ? (
                    <ThreadDetailsControl
                      type="button"
                      tone="muted"
                      aria-expanded={showAllReferenced}
                      onClick={() => setShowAllReferenced((prev) => !prev)}
                    >
                      {showAllReferenced
                        ? gt("Show less")
                        : gt("Show all ({count})", { count: outputGroups.referenced.length })}
                    </ThreadDetailsControl>
                  ) : null}
                </div>
              )
            ) : null}
          </div>
        </InspectorSection>
      ) : null}
    </>
  );
}
