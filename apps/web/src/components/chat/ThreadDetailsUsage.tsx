import type {
  ThreadStructure,
  ThreadStructureVisibleTurnItem,
} from "@coop-code/client-runtime/state/shell";
import {
  contextConnectors,
  contextOutputs,
  resolveThreadContextBudget,
  resolveThreadPresetMaxContextTokens,
} from "./threadDetailsContext.logic";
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
import { useGT } from "gt-react";
import { createContext, useContext, useMemo } from "react";

import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { useRightPanelStore } from "../../rightPanelStore";
import { ContextUsageMiniPill } from "./ContextUsageMiniPill";
import { InspectorSection } from "./InspectorSection";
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

  const modelMaxTokens = usage?.maxTokens ?? d?.modelConfig?.maxContextTokens ?? 0;
  const used = usage?.usedTokens;
  const rawCompactAt =
    usage?.compactsAutomatically === false ? null : (usage?.autoCompactThreshold ?? null);
  const presetMaxContextTokens =
    d?.presetMaxContextTokens ?? resolveThreadPresetMaxContextTokens(d?.threadTags);
  const budget = resolveThreadContextBudget({
    usedTokens: used,
    modelMaxTokens,
    presetMaxContextTokens,
    autoCompactThreshold: rawCompactAt,
  });
  const maxTokens = budget.effectiveMaxTokens;
  const compactAt = budget.effectiveCompactAt;
  const space = budget.space;
  const usedPct = budget.usedPercent;
  const formatPct = (value: number) =>
    maxTokens ? Math.min(100, (100 * value) / maxTokens).toFixed(1) + "%" : "–";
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
      <InspectorSection
        id="context"
        headingId="thread-details-context-heading"
        title={gt("Context")}
        data-thread-details-context=""
        collapsedSummary={
          <ContextUsageMiniPill
            usedTokens={used}
            maxTokens={maxTokens}
            {...(used != null && maxTokens
              ? {
                  tooltipLabel: gt("{used} / {max} ({percent}%)", {
                    used: formatTokens(used),
                    max: formatTokens(maxTokens),
                    percent: usedPct,
                  }),
                }
              : {})}
          />
        }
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
            className="max-h-40 overflow-y-auto px-2.5"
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
      {outputs.length > 0 ? (
        <InspectorSection
          id="outputs"
          headingId="thread-details-outputs-heading"
          title={gt("Output")}
          data-thread-details-outputs=""
          collapsedSummary={
            outputs.length > 0 ? (
              <span className="text-xs text-muted-foreground">
                {gt("{count} files", { count: outputs.length })}
              </span>
            ) : undefined
          }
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
        </InspectorSection>
      ) : null}
    </>
  );
}
