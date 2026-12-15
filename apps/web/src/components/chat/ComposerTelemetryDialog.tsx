import type {
  CompactionTrigger,
  EnvironmentId,
  OrchestrationV2Subagent,
  ThreadId,
  ThreadTokenUsageSnapshot,
} from "@coop-code/contracts";
import { formatDuration } from "@coop-code/shared/orchestrationTimingCopy";
import { formatUsd } from "@coop-code/shared/usageFormat";
import { useGT, useLocale, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  BotIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  FilePenLineIcon,
  FileSearchIcon,
  TerminalIcon,
} from "lucide-react";
import { useState } from "react";

import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import type { ContextUsageTone } from "./ContextUsageMiniPill";
import { formatCompactTokenCount } from "./composerTelemetry.logic";
import {
  deriveComposerTelemetryDialogModel,
  type ComposerTelemetryDialogLogicInput,
  type ComposerTelemetryDialogModel,
  type TelemetryAnomalyKind,
  type TelemetryCompactionRow,
  type TelemetryTurnTrend,
  type TokenBreakdownRow,
  type ToolDistributionBucket,
} from "./composerTelemetryDialog.logic";

export interface ComposerTelemetryDialogProps extends Omit<
  ComposerTelemetryDialogLogicInput,
  "resolveMessage"
> {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly activeModelLabel?: string | null | undefined;
  readonly onSelectThread?:
    | ((threadId: ThreadId, environmentId?: EnvironmentId) => void)
    | undefined;
}

const SKILL_PREVIEW_LIMIT = 6;
const SUBAGENT_PREVIEW_LIMIT = 5;
const TOP_OBJECTS_LIMIT = 5;
const PROMPT_TRUNCATE_LIMIT = 84;

function toneTextClass(tone: ContextUsageTone): string {
  if (tone === "critical") return "text-error";
  if (tone === "warning") return "text-warning";
  return "text-emerald-accent";
}

function formatReportedCost(
  cost: NonNullable<ThreadTokenUsageSnapshot["cost"]>,
  locale: string | undefined,
): string {
  const currency = cost.currency.trim();
  if (currency.toUpperCase() === "USD") {
    return formatUsd(cost.amount, locale);
  }
  const intlLocale = locale === undefined || locale === "en" ? "en-US" : locale;
  try {
    return new Intl.NumberFormat(intlLocale, {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(cost.amount);
  } catch {
    return `${cost.amount.toFixed(2)} ${currency}`;
  }
}

function formatEpochRelative(
  atMs: number | null,
  now: number,
  messages: ReturnType<typeof useMessages>,
): string | null {
  if (atMs === null || !Number.isFinite(atMs)) return null;
  const label = formatRelativeTimeLabel(new Date(atMs).toISOString(), now, messages);
  return label.length > 0 ? label : null;
}

function truncatePrompt(prompt: string): string {
  const normalized = prompt.replace(/\s+/g, " ").trim();
  if (normalized.length <= PROMPT_TRUNCATE_LIMIT) return normalized;
  return `${normalized.slice(0, PROMPT_TRUNCATE_LIMIT - 1).trimEnd()}…`;
}

function statusToneClass(status: string): string {
  if (status === "failed" || status === "error") return "text-error";
  if (status === "running" || status === "waiting" || status === "pending") return "text-warning";
  if (status === "completed") return "text-emerald-accent";
  return "text-text-muted";
}

function TokenBarRow({
  label,
  row,
  sublabel,
}: {
  readonly label: string;
  readonly row: TokenBreakdownRow;
  readonly sublabel?: string | undefined;
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="truncate text-text-muted">
          {label}
          {sublabel ? <span className="ms-1 text-2xs text-text-muted">({sublabel})</span> : null}
        </span>
        <span className="shrink-0 tabular-nums text-text-primary">
          {formatCompactTokenCount(row.tokens)}
          <span className="ms-1.5 text-2xs text-text-muted">{row.percentLabel}</span>
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-track">
        {row.percent > 0 ? (
          <div
            className="h-full rounded-full"
            style={{ width: `${row.percent.toFixed(1)}%`, backgroundColor: row.color }}
          />
        ) : null}
      </div>
    </div>
  );
}

function TimingBreakdownSection({
  timing,
}: {
  readonly timing: ComposerTelemetryDialogModel["timing"];
}) {
  const gt = useGT();
  const messages = useMessages();
  const outputMs = Math.max(0, timing.outputMs ?? 0);
  const toolMs = Math.max(0, timing.toolMs ?? 0);
  const otherMs = Math.max(0, timing.otherMs ?? 0);
  const totalMs = outputMs + toolMs + otherMs;
  if (totalMs <= 0) return null;

  const segments = [
    { id: "model", label: gt("Model"), ms: outputMs, color: "var(--info)" },
    { id: "tools", label: gt("Tools"), ms: toolMs, color: "var(--warning)" },
    {
      id: "other",
      label: gt("Approvals & subagents"),
      ms: otherMs,
      color: "var(--text-secondary)",
    },
  ] as const;

  return (
    <section className="flex flex-col gap-2 rounded-xl border border-border/70 bg-muted/25 p-3.5 tabular-nums">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-text-primary">{gt("Time breakdown")}</h3>
        <span className="text-xs font-medium text-text-primary">
          {formatDuration(totalMs, messages)}
        </span>
      </div>
      <div className="flex h-2 w-full overflow-hidden rounded-full bg-track">
        {segments.map((seg) =>
          seg.ms > 0 ? (
            <div
              key={seg.id}
              className="h-full"
              style={{
                width: `${((seg.ms / totalMs) * 100).toFixed(1)}%`,
                backgroundColor: seg.color,
              }}
            />
          ) : null,
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs text-text-muted">
        {segments.map((seg) => {
          const share = Math.round((seg.ms / totalMs) * 100);
          return (
            <span key={seg.id} className="inline-flex items-center gap-1.5">
              <span className="size-2 rounded-full" style={{ backgroundColor: seg.color }} />
              <span>{seg.label}</span>
              <span className="font-medium text-text-primary">
                {seg.ms > 0 ? formatDuration(seg.ms, messages) : "0ms"}
              </span>
              <span>{`(${share}%)`}</span>
            </span>
          );
        })}
      </div>
    </section>
  );
}

const CHART_W = 560;
const CHART_H = 104;
const CHART_PAD_X = 14;
const CHART_PAD_Y = 12;

function TurnTrendsSection({ turnTrends }: { readonly turnTrends: readonly TelemetryTurnTrend[] }) {
  const gt = useGT();
  const messages = useMessages();
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [pinnedId, setPinnedId] = useState<string | null>(null);

  const validTrends = turnTrends.filter(
    (turn) =>
      turn.usedTokens !== null ||
      turn.cacheHitPercent !== null ||
      turn.inputTokens !== null ||
      turn.outputTokens !== null,
  );
  if (validTrends.length < 2) return null;

  const fallbackMaxUsed = Math.max(1, ...validTrends.map((t) => t.usedTokens ?? 0));
  const plotW = CHART_W - CHART_PAD_X * 2;
  const plotH = CHART_H - CHART_PAD_Y * 2;
  const points = validTrends.map((turn, idx) => {
    const x = CHART_PAD_X + (idx / (validTrends.length - 1)) * plotW;
    const contextPct =
      turn.usedTokens !== null
        ? turn.maxTokens !== null && turn.maxTokens > 0
          ? Math.min(100, Math.max(0, (turn.usedTokens / turn.maxTokens) * 100))
          : Math.min(100, Math.max(0, (turn.usedTokens / fallbackMaxUsed) * 100))
        : null;
    const cachePct =
      turn.cacheHitPercent !== null ? Math.min(100, Math.max(0, turn.cacheHitPercent)) : null;
    return {
      turn,
      x,
      contextY: contextPct !== null ? CHART_PAD_Y + plotH * (1 - contextPct / 100) : null,
      cacheY: cachePct !== null ? CHART_PAD_Y + plotH * (1 - cachePct / 100) : null,
    };
  });

  const contextCoords = points
    .filter((pt): pt is typeof pt & { readonly contextY: number } => pt.contextY !== null)
    .map((pt) => `${pt.x.toFixed(1)},${pt.contextY.toFixed(1)}`);
  const cacheCoords = points
    .filter((pt): pt is typeof pt & { readonly cacheY: number } => pt.cacheY !== null)
    .map((pt) => `${pt.x.toFixed(1)},${pt.cacheY.toFixed(1)}`);

  const activeId = hoveredId ?? pinnedId;
  const activeTurn =
    activeId !== null ? (validTrends.find((turn) => turn.turnId === activeId) ?? null) : null;

  return (
    <section className="flex flex-col gap-2 rounded-xl border border-border/70 bg-muted/25 p-3.5 tabular-nums">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-text-primary">{gt("Turn trends")}</h3>
        <div className="flex flex-wrap items-center gap-3 text-2xs text-text-muted">
          <span className="inline-flex items-center gap-1">
            <span className="h-0.5 w-3 rounded-full bg-emerald-accent" />
            {gt("Context")}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-0.5 w-3 border-t border-dashed border-info" />
            {gt("Cache hit")}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="size-1.5 rounded-full bg-warning" />
            {gt("Compacted / warning")}
          </span>
        </div>
      </div>

      <div className="relative h-28 w-full rounded-lg border border-border/50 bg-background/50">
        <svg
          aria-hidden="true"
          viewBox={`0 0 ${CHART_W} ${CHART_H}`}
          preserveAspectRatio="none"
          className="size-full"
        >
          {[0, 0.5, 1].map((frac) => {
            const y = CHART_PAD_Y + plotH * frac;
            return (
              <line
                key={frac}
                x1={CHART_PAD_X}
                x2={CHART_W - CHART_PAD_X}
                y1={y}
                y2={y}
                stroke="var(--border)"
                strokeOpacity={0.5}
                strokeWidth={1}
              />
            );
          })}
          {points.map((pt) =>
            pt.turn.compacted ? (
              <line
                key={`cmp-${pt.turn.turnId}`}
                x1={pt.x}
                x2={pt.x}
                y1={CHART_PAD_Y}
                y2={CHART_H - CHART_PAD_Y}
                stroke="var(--warning)"
                strokeDasharray="3 2"
                strokeWidth={1.2}
              />
            ) : null,
          )}
          {contextCoords.length >= 2 ? (
            <polyline
              fill="none"
              stroke="var(--emerald-accent)"
              strokeWidth={1.75}
              points={contextCoords.join(" ")}
            />
          ) : null}
          {cacheCoords.length >= 2 ? (
            <polyline
              fill="none"
              stroke="var(--info)"
              strokeDasharray="4 3"
              strokeWidth={1.5}
              points={cacheCoords.join(" ")}
            />
          ) : null}
          {points.map((pt) => {
            const isSelected = activeTurn?.turnId === pt.turn.turnId;
            return (
              <g key={pt.turn.turnId}>
                {pt.contextY !== null ? (
                  <circle
                    cx={pt.x}
                    cy={pt.contextY}
                    r={isSelected ? 4 : pt.turn.warning ? 3.5 : 2.5}
                    fill={pt.turn.warning ? "var(--warning)" : "var(--emerald-accent)"}
                    stroke={pt.turn.warning ? "var(--warning)" : "var(--background)"}
                    strokeWidth={1}
                  />
                ) : null}
                {pt.cacheY !== null ? (
                  <circle cx={pt.x} cy={pt.cacheY} r={isSelected ? 3.2 : 2} fill="var(--info)" />
                ) : null}
              </g>
            );
          })}
        </svg>

        <div className="absolute inset-0 flex">
          {validTrends.map((turn) => (
            <button
              key={turn.turnId}
              type="button"
              aria-label={gt("Turn {ordinal}", { ordinal: turn.turnOrdinal })}
              aria-pressed={pinnedId === turn.turnId}
              onMouseEnter={() => setHoveredId(turn.turnId)}
              onMouseLeave={() => setHoveredId((cur) => (cur === turn.turnId ? null : cur))}
              onFocus={() => setHoveredId(turn.turnId)}
              onBlur={() => setHoveredId((cur) => (cur === turn.turnId ? null : cur))}
              onClick={() => setPinnedId((cur) => (cur === turn.turnId ? null : turn.turnId))}
              className="h-full flex-1 cursor-pointer bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
            />
          ))}
        </div>
      </div>

      {activeTurn !== null ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-border/60 bg-background/60 px-2.5 py-1.5 text-2xs text-text-muted">
          <span className="font-semibold text-text-primary">
            {gt("Turn {ordinal}", { ordinal: activeTurn.turnOrdinal })}
          </span>
          {activeTurn.inputTokens !== null ? (
            <span>
              {gt("Input {count}", { count: formatCompactTokenCount(activeTurn.inputTokens) })}
            </span>
          ) : null}
          {activeTurn.cacheHitPercent !== null ? (
            <span className="text-info">
              {gt("Cache {percent}%", { percent: activeTurn.cacheHitPercent.toFixed(1) })}
            </span>
          ) : null}
          {activeTurn.outputTokens !== null ? (
            <span>
              {gt("Output {count}", { count: formatCompactTokenCount(activeTurn.outputTokens) })}
            </span>
          ) : null}
          {activeTurn.durationMs !== null ? (
            <span>{formatDuration(activeTurn.durationMs, messages)}</span>
          ) : null}
          {activeTurn.compacted ? (
            <span className="rounded bg-warning/15 px-1.5 py-0.5 font-medium text-warning">
              {gt("Compacted")}
            </span>
          ) : null}
          {activeTurn.warning ? (
            <span className="rounded bg-warning/15 px-1.5 py-0.5 font-medium text-warning">
              {gt("Prefix cache hit rate dropped")}
            </span>
          ) : null}
        </div>
      ) : (
        <span className="text-2xs text-text-muted">
          {gt("Hover or click a turn point to inspect details.")}
        </span>
      )}
    </section>
  );
}

function UsageLimitsSection({
  usageLimits,
  activeModelLabel,
}: {
  readonly usageLimits: ComposerTelemetryDialogModel["usageLimits"];
  readonly activeModelLabel?: string | null | undefined;
}) {
  const gt = useGT();
  const gridClass =
    usageLimits.cards.length > 1
      ? "grid grid-cols-1 gap-2 sm:grid-cols-2"
      : "grid grid-cols-1 gap-2";

  return (
    <section className="rounded-xl border border-border/70 bg-muted/25 p-3.5 tabular-nums">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-text-primary">{gt("Model usage limits")}</h3>
        {activeModelLabel ? (
          <span className="truncate text-2xs text-text-muted">{activeModelLabel}</span>
        ) : null}
      </div>
      {usageLimits.cards.length > 0 ? (
        <div className={gridClass}>
          {usageLimits.cards.map((card) => (
            <div
              key={card.key}
              className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-background/50 p-2.5"
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="truncate text-xs font-medium text-text-primary">
                  {card.showProviderLabel
                    ? `${card.providerLabel} · ${card.windowLabel}`
                    : card.windowLabel}
                </span>
                <span className={`shrink-0 text-xs font-semibold ${toneTextClass(card.tone)}`}>
                  {gt("{percent}% left", { percent: card.remainingPercent })}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-track">
                {card.remainingPercent > 0 ? (
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${card.remainingPercent}%`,
                      backgroundColor: card.fillColor,
                    }}
                  />
                ) : null}
              </div>
              {card.resetsLabel ? (
                <span className="text-2xs text-text-muted">{card.resetsLabel}</span>
              ) : null}
            </div>
          ))}
        </div>
      ) : (
        <p className="text-xs text-text-muted">
          {usageLimits.unavailableMessage ??
            gt("No provider usage limits reported for this session.")}
        </p>
      )}
    </section>
  );
}

function ToolObjectRow({
  bucketId,
  item,
}: {
  readonly bucketId: ToolDistributionBucket["id"];
  readonly item: ToolDistributionBucket["topObjects"][number];
}) {
  const gt = useGT();
  const messages = useMessages();
  const isMono = bucketId === "terminal_commands" || bucketId === "code_edits_writes";

  return (
    <div className="flex items-center justify-between gap-2 text-2xs">
      <span
        className={
          isMono
            ? "min-w-0 truncate font-mono text-text-primary"
            : "min-w-0 truncate text-text-primary"
        }
      >
        {item.label}
      </span>
      <span className="flex shrink-0 items-center gap-1.5 text-text-muted">
        {bucketId === "code_edits_writes" ? (
          <>
            <span>{`${item.count}x`}</span>
            {item.additions > 0 || item.deletions > 0 ? (
              <span>
                <span className="text-diff-addition-foreground">{`+${item.additions}`}</span>
                {" / "}
                <span className="text-diff-deletion-foreground">{`-${item.deletions}`}</span>
              </span>
            ) : item.fileCount > 0 ? (
              <span>
                {gt("{count, plural, one {{count} file} other {{count} files}}", {
                  count: item.fileCount,
                })}
              </span>
            ) : null}
          </>
        ) : bucketId === "terminal_commands" ? (
          <>
            {item.durationMs !== null ? (
              <span>{formatDuration(item.durationMs, messages)}</span>
            ) : null}
            {item.exitCode !== null ? (
              <span className={item.exitCode !== 0 ? "font-medium text-error" : undefined}>
                {gt("exit {code}", { code: item.exitCode })}
              </span>
            ) : null}
          </>
        ) : bucketId === "subagents_mcp" ? (
          <>
            {item.status !== null ? (
              <span className={statusToneClass(item.status)}>
                {localizeStatus(item.status, gt)}
              </span>
            ) : null}
            <span>{`${item.count}x`}</span>
            {item.durationMs !== null ? (
              <span>{formatDuration(item.durationMs, messages)}</span>
            ) : null}
          </>
        ) : (
          <>
            <span>{`${item.count}x`}</span>
            {item.estimatedTokens > 0 ? (
              <span>
                {gt("~{count} tok", { count: formatCompactTokenCount(item.estimatedTokens) })}
              </span>
            ) : null}
          </>
        )}
        {item.failedCount > 0 ? (
          <span className="font-medium text-error">
            {gt("{count} failed", { count: item.failedCount })}
          </span>
        ) : null}
      </span>
    </div>
  );
}

function localizeStatus(status: string, gt: ReturnType<typeof useGT>): string {
  switch (status) {
    case "running":
      return gt("Running");
    case "completed":
      return gt("Completed");
    case "failed":
      return gt("Failed");
    case "waiting":
      return gt("Waiting");
    case "pending":
      return gt("Pending");
    case "cancelled":
      return gt("Cancelled");
    case "interrupted":
      return gt("Interrupted");
    case "idle":
      return gt("Idle");
    default:
      return status;
  }
}

function ToolDistributionCard({
  buckets,
}: {
  readonly buckets: ComposerTelemetryDialogModel["toolDistribution"];
}) {
  const gt = useGT();
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<ToolDistributionBucket["id"]>>(
    () => new Set(),
  );

  const toggleBucket = (id: ToolDistributionBucket["id"]) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const metaForBucket = (id: ToolDistributionBucket["id"]) => {
    switch (id) {
      case "file_read_search":
        return { label: gt("File reads & search"), Icon: FileSearchIcon };
      case "terminal_commands":
        return { label: gt("Terminal & commands"), Icon: TerminalIcon };
      case "code_edits_writes":
        return { label: gt("Code edits & writes"), Icon: FilePenLineIcon };
      case "subagents_mcp":
        return { label: gt("Subagents & MCP"), Icon: BotIcon };
    }
  };

  return (
    <section className="flex flex-col gap-2 rounded-xl border border-border/70 bg-muted/25 p-3.5 tabular-nums">
      <h3 className="text-xs font-medium text-text-primary">{gt("Session tool distribution")}</h3>
      <div className="flex flex-col gap-1.5">
        {buckets.map((bucket) => {
          const { label, Icon } = metaForBucket(bucket.id);
          const isExpanded = expandedIds.has(bucket.id);
          const hasLineDelta = bucket.additions > 0 || bucket.deletions > 0;
          const fileCount = bucket.fileCount;
          const detailLabel = hasLineDelta
            ? `+${bucket.additions} / -${bucket.deletions}`
            : bucket.id === "code_edits_writes" && fileCount > 0
              ? gt("{count, plural, one {{count} file} other {{count} files}}", {
                  count: fileCount,
                })
              : bucket.estimatedTokens > 0
                ? `~${formatCompactTokenCount(bucket.estimatedTokens)} tok`
                : null;
          const topObjects = bucket.topObjects.slice(0, TOP_OBJECTS_LIMIT);

          return (
            <div key={bucket.id} className="rounded-lg border border-border/50 bg-background/40">
              <button
                type="button"
                aria-expanded={isExpanded}
                onClick={() => toggleBucket(bucket.id)}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors duration-150 hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60 motion-reduce:transition-none"
              >
                <span className="flex min-w-0 items-center gap-1.5 text-text-muted">
                  {isExpanded ? (
                    <ChevronDownIcon className="size-3 shrink-0 opacity-75" aria-hidden="true" />
                  ) : (
                    <ChevronRightIcon className="size-3 shrink-0 opacity-75" aria-hidden="true" />
                  )}
                  <Icon className="size-3.5 shrink-0 opacity-75" aria-hidden="true" />
                  <span className="truncate">{label}</span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5 text-right">
                  {bucket.failedCount > 0 ? (
                    <span className="text-2xs font-medium text-error">
                      {gt("{count} failed", { count: bucket.failedCount })}
                    </span>
                  ) : null}
                  <span className="font-medium text-text-primary">
                    {gt("{count, plural, one {{count} call} other {{count} calls}}", {
                      count: bucket.count,
                    })}
                  </span>
                  {detailLabel ? (
                    <span className="text-2xs text-text-muted">{detailLabel}</span>
                  ) : null}
                </span>
              </button>

              {isExpanded ? (
                <div className="flex flex-col gap-2 border-t border-border/50 px-2.5 py-2">
                  {bucket.omittedCount > 0 ? (
                    <span className="text-2xs text-text-muted">
                      {gt(
                        "Estimates use loaded text only. {count, plural, one {# large output omitted} other {# large outputs omitted}}.",
                        { count: bucket.omittedCount },
                      )}
                    </span>
                  ) : null}
                  {bucket.tools.length > 0 ? (
                    <div className="flex flex-col gap-1.5">
                      {bucket.tools.map((tool) => {
                        const toolLabel = tool.name === "subagent" ? gt("Subagent") : tool.name;
                        const clampedPct = Math.min(100, Math.max(0, tool.percent));
                        return (
                          <div key={tool.name} className="flex flex-col gap-0.5 text-2xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate font-medium text-text-primary">
                                {toolLabel}
                              </span>
                              <span className="flex shrink-0 items-center gap-1.5 text-text-muted">
                                <span>{`${tool.count}x`}</span>
                                {tool.failedCount > 0 ? (
                                  <span className="font-medium text-error">
                                    {gt("{count} failed", { count: tool.failedCount })}
                                  </span>
                                ) : null}
                                <span>{`${Math.round(clampedPct)}%`}</span>
                                {tool.estimatedTokens > 0 ? (
                                  <span>
                                    {gt("~{count} tok", {
                                      count: formatCompactTokenCount(tool.estimatedTokens),
                                    })}
                                  </span>
                                ) : null}
                              </span>
                            </div>
                            <div className="h-1 w-full overflow-hidden rounded-full bg-track">
                              {clampedPct > 0 ? (
                                <div
                                  className="h-full rounded-full bg-info/80"
                                  style={{ width: `${clampedPct.toFixed(1)}%` }}
                                />
                              ) : null}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                  {topObjects.length > 0 ? (
                    <div className="flex flex-col gap-1 border-t border-border/40 pt-1.5">
                      {topObjects.map((item) => (
                        <ToolObjectRow
                          key={`${bucket.id}:${item.label}:${item.durationMs ?? ""}:${item.exitCode ?? ""}:${item.count}`}
                          bucketId={bucket.id}
                          item={item}
                        />
                      ))}
                    </div>
                  ) : null}
                  {bucket.tools.length === 0 && topObjects.length === 0 ? (
                    <span className="text-2xs text-text-muted">
                      {gt("No tool calls recorded in this category.")}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function compactionTriggerLabel(
  trigger: CompactionTrigger | null,
  gt: ReturnType<typeof useGT>,
): string | null {
  if (trigger === "auto") return gt("Auto");
  if (trigger === "manual") return gt("Manual");
  return null;
}

function CompactionValueSummary({
  row,
  isPending,
}: {
  readonly row: TelemetryCompactionRow;
  readonly isPending: boolean;
}) {
  const gt = useGT();
  if (row.beforeTokenCount !== null && row.afterTokenCount !== null) {
    return (
      <span className="font-medium text-text-primary">
        {`${formatCompactTokenCount(row.beforeTokenCount)} → ${formatCompactTokenCount(row.afterTokenCount)}`}
        {row.savedPercentLabel ? (
          <span className="ms-1 text-2xs text-emerald-accent">{`(-${row.savedPercentLabel})`}</span>
        ) : null}
      </span>
    );
  }
  if (row.afterTokenCount === null) {
    const statusText = isPending
      ? gt("Waiting for next reply")
      : gt("Post-compaction usage not reported");
    return (
      <span className="font-medium text-text-primary">
        {row.beforeTokenCount !== null
          ? gt("Before compaction {before} · {status}", {
              before: formatCompactTokenCount(row.beforeTokenCount),
              status: statusText,
            })
          : statusText}
      </span>
    );
  }
  return (
    <span className="font-medium text-text-primary">
      {gt("After {after}", { after: formatCompactTokenCount(row.afterTokenCount) })}
    </span>
  );
}

function CompactionMetaRow({
  row,
  now,
}: {
  readonly row: TelemetryCompactionRow;
  readonly now: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const triggerText = compactionTriggerLabel(row.trigger, gt);
  const timeText = formatEpochRelative(row.completedAtMs, now, messages);
  const turnText =
    row.turnOrdinal !== null ? gt("Turn {ordinal}", { ordinal: row.turnOrdinal }) : null;
  const parts = [triggerText, turnText, timeText].filter((part): part is string => part !== null);
  if (parts.length === 0) return null;
  return <span className="text-2xs text-text-muted">{parts.join(" · ")}</span>;
}

function CompactionHistoryEntry({
  row,
  isPending,
  now,
  summaryExpanded,
  onToggleSummary,
}: {
  readonly row: TelemetryCompactionRow;
  readonly isPending: boolean;
  readonly now: number;
  readonly summaryExpanded: boolean;
  readonly onToggleSummary: () => void;
}) {
  const gt = useGT();
  const summary = row.summary?.trim() ?? "";

  return (
    <div className="flex flex-col gap-1 rounded-lg border border-border/50 bg-background/50 p-2 text-2xs">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <CompactionMetaRow row={row} now={now} />
        <CompactionValueSummary row={row} isPending={isPending} />
      </div>
      {summary.length > 0 ? (
        <div className="flex flex-col items-start gap-0.5">
          <p className={summaryExpanded ? "text-text-muted" : "line-clamp-2 text-text-muted"}>
            {summary}
          </p>
          <button
            type="button"
            aria-expanded={summaryExpanded}
            onClick={onToggleSummary}
            className="cursor-pointer rounded text-2xs font-medium text-info hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
          >
            {summaryExpanded ? gt("Show less") : gt("Show more")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function SkillsBlock({
  skillRows,
  fallbackNames,
}: {
  readonly skillRows: ComposerTelemetryDialogModel["skillRows"];
  readonly fallbackNames: readonly string[];
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [selectedName, setSelectedName] = useState<string | null>(null);

  const orderedSkills = [
    ...skillRows.filter((row) => row.count > 0),
    ...skillRows.filter((row) => row.count === 0),
  ];
  const triggeredCount = orderedSkills.filter((row) => row.count > 0).length;
  const visibleSkills = expanded ? orderedSkills : orderedSkills.slice(0, SKILL_PREVIEW_LIMIT);
  const hiddenCount = Math.max(0, orderedSkills.length - visibleSkills.length);
  const selectedSkill =
    selectedName !== null
      ? (orderedSkills.find((row) => row.skill.name === selectedName) ?? null)
      : null;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-2xs text-text-muted">
          {triggeredCount > 0
            ? gt("Skills ({triggered} triggered / {total})", {
                triggered: triggeredCount,
                total: orderedSkills.length,
              })
            : gt("Available skills")}
        </span>
        {orderedSkills.length > SKILL_PREVIEW_LIMIT ? (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="cursor-pointer rounded text-2xs font-medium text-info hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
          >
            {expanded ? gt("Show less") : gt("Show {count} more", { count: hiddenCount })}
          </button>
        ) : null}
      </div>

      {orderedSkills.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {visibleSkills.map((row) => {
            const label = row.skill.displayName ?? row.skill.name;
            const isSelected = selectedSkill?.skill.name === row.skill.name;
            const isTriggered = row.count > 0;
            return (
              <button
                key={row.skill.name}
                type="button"
                aria-pressed={isSelected}
                onClick={() =>
                  setSelectedName((cur) => (cur === row.skill.name ? null : row.skill.name))
                }
                className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-1.5 py-0.5 text-2xs transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60 motion-reduce:transition-none ${
                  isTriggered
                    ? "border-emerald-accent/40 bg-emerald-accent/10 font-medium text-text-primary hover:bg-emerald-accent/15"
                    : "border-border/60 bg-background/60 text-text-muted hover:text-text-primary"
                } ${isSelected ? "ring-1 ring-ring" : ""}`}
              >
                <span>{label}</span>
                {isTriggered ? (
                  <span className="rounded bg-emerald-accent/20 px-1 text-3xs font-semibold text-emerald-accent">
                    {`${row.count}x`}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : fallbackNames.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {fallbackNames.slice(0, SKILL_PREVIEW_LIMIT).map((name) => (
            <span
              key={name}
              className="rounded-md border border-border/60 bg-background/60 px-1.5 py-0.5 text-2xs text-text-primary"
            >
              {name}
            </span>
          ))}
        </div>
      ) : (
        <span className="text-xs text-text-muted">{gt("No skills configured")}</span>
      )}

      {selectedSkill !== null ? (
        <div className="flex flex-col gap-1 rounded-lg border border-border/60 bg-background/70 p-2 text-2xs">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="font-medium text-text-primary">
              {selectedSkill.skill.displayName ?? selectedSkill.skill.name}
              {selectedSkill.skill.displayName &&
              selectedSkill.skill.displayName !== selectedSkill.skill.name ? (
                <span className="ms-1.5 font-mono text-text-muted">{selectedSkill.skill.name}</span>
              ) : null}
            </span>
            <span className="flex items-center gap-1.5 text-text-muted">
              {selectedSkill.skill.scope ? (
                <span className="rounded bg-track px-1.5 py-0.5">{selectedSkill.skill.scope}</span>
              ) : null}
              <span className="font-medium text-text-primary">
                {gt("{count, plural, one {{count} trigger} other {{count} triggers}}", {
                  count: selectedSkill.count,
                })}
              </span>
            </span>
          </div>
          {(selectedSkill.skill.shortDescription ?? selectedSkill.skill.description) ? (
            <p className="text-text-muted">
              {selectedSkill.skill.shortDescription ?? selectedSkill.skill.description}
            </p>
          ) : null}
          <span className="break-all font-mono text-3xs text-text-muted">
            {selectedSkill.skill.path}
          </span>
        </div>
      ) : null}
    </div>
  );
}

function SkillsCompactionCard({
  compactionCount,
  skillsAndCompaction,
  compactionHistory,
  skillRows,
  context,
  now,
}: {
  readonly compactionCount: number;
  readonly skillsAndCompaction: ComposerTelemetryDialogModel["skillsAndCompaction"];
  readonly compactionHistory: readonly TelemetryCompactionRow[];
  readonly skillRows: ComposerTelemetryDialogModel["skillRows"];
  readonly context: ComposerTelemetryDialogModel["context"];
  readonly now: number;
}) {
  const gt = useGT();
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [expandedSummaries, setExpandedSummaries] = useState<ReadonlySet<string>>(() => new Set());

  const totalCompactions = Math.max(compactionCount, compactionHistory.length);
  const hasHistory = compactionHistory.length > 0;
  const latestCompaction: TelemetryCompactionRow | null =
    compactionHistory.length > 0
      ? compactionHistory[compactionHistory.length - 1]!
      : skillsAndCompaction.latestCompaction !== null
        ? {
            ...skillsAndCompaction.latestCompaction,
            id: "latest",
            completedAtMs: null,
            turnOrdinal: null,
            trigger: null,
            summary: null,
          }
        : null;

  const toggleHistory = () => setHistoryExpanded((prev) => !prev);
  const toggleSummary = (key: string) => {
    setExpandedSummaries((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <section className="flex flex-col gap-2.5 rounded-xl border border-border/70 bg-muted/25 p-3.5 tabular-nums">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-text-primary">{gt("Skills & compaction")}</h3>
        {totalCompactions > 0 ? (
          hasHistory ? (
            <button
              type="button"
              aria-expanded={historyExpanded}
              onClick={toggleHistory}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning transition-colors duration-150 hover:bg-warning/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60 motion-reduce:transition-none"
            >
              <span>{gt("Compacted {count}x", { count: totalCompactions })}</span>
              {historyExpanded ? (
                <ChevronDownIcon className="size-3 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronRightIcon className="size-3 shrink-0" aria-hidden="true" />
              )}
            </button>
          ) : (
            <span className="rounded-md bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning">
              {gt("Compacted {count}x", { count: totalCompactions })}
            </span>
          )
        ) : (
          <span className="rounded-md bg-track px-1.5 py-0.5 text-2xs text-text-muted">
            {gt("Not compacted")}
          </span>
        )}
      </div>

      <SkillsBlock skillRows={skillRows} fallbackNames={skillsAndCompaction.enabledSkillNames} />

      <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2 text-xs">
        {latestCompaction !== null ? (
          hasHistory ? (
            <button
              type="button"
              aria-expanded={historyExpanded}
              onClick={toggleHistory}
              className="-mx-1.5 flex w-[calc(100%+0.75rem)] cursor-pointer flex-col gap-0.5 rounded-lg px-1.5 py-1 text-left transition-colors duration-150 hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60 motion-reduce:transition-none"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-text-muted">{gt("Last compaction")}</span>
                <CompactionValueSummary
                  row={latestCompaction}
                  isPending={context.isCompactedPending}
                />
              </div>
              <CompactionMetaRow row={latestCompaction} now={now} />
            </button>
          ) : (
            <div className="flex flex-col gap-0.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-text-muted">{gt("Last compaction")}</span>
                <CompactionValueSummary
                  row={latestCompaction}
                  isPending={context.isCompactedPending}
                />
              </div>
              <CompactionMetaRow row={latestCompaction} now={now} />
            </div>
          )
        ) : null}

        {historyExpanded && hasHistory ? (
          <div className="flex flex-col gap-1.5 pt-0.5">
            {compactionHistory.map((row) => {
              const entryKey = row.id;
              return (
                <CompactionHistoryEntry
                  key={entryKey}
                  row={row}
                  isPending={row === latestCompaction && context.isCompactedPending}
                  now={now}
                  summaryExpanded={expandedSummaries.has(entryKey)}
                  onToggleSummary={() => toggleSummary(entryKey)}
                />
              );
            })}
          </div>
        ) : null}

        {context.untilAutoCompactTokens !== null ? (
          <span className="text-2xs text-text-muted">
            {context.autoCompactSourceLabel !== null
              ? gt("{count} tokens until auto-compaction ({source})", {
                  count: formatCompactTokenCount(context.untilAutoCompactTokens),
                  source: `${formatCompactTokenCount(context.compactBudgetTokens)} · ${context.autoCompactSourceLabel}`,
                })
              : gt("{count} tokens until auto-compaction", {
                  count: formatCompactTokenCount(context.untilAutoCompactTokens),
                })}
          </span>
        ) : latestCompaction === null ? (
          <span className="text-2xs text-text-muted">
            {gt("No compactions in this thread yet.")}
          </span>
        ) : null}
      </div>
    </section>
  );
}

function SubagentRowContent({
  subagent,
  durationMs,
  navigable,
}: {
  readonly subagent: OrchestrationV2Subagent;
  readonly durationMs: number | null;
  readonly navigable: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const title =
    subagent.title?.trim() ||
    subagent.remoteChild?.title?.trim() ||
    truncatePrompt(subagent.prompt) ||
    gt("Subagent");
  const modelName =
    subagent.executedModel ?? subagent.model ?? subagent.modelSelection?.model ?? null;
  const retry = subagent.connectionRetry;
  const retryLabel =
    retry !== undefined
      ? retry.maxAttempts !== null
        ? gt("Retry {attempt}/{max}", { attempt: retry.attempt, max: retry.maxAttempts })
        : gt("Retry {attempt}", { attempt: retry.attempt })
      : null;

  return (
    <>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-xs font-medium text-text-primary">{title}</span>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-text-muted">
          {modelName ? <span className="truncate font-mono">{modelName}</span> : null}
          {subagent.remoteChild?.label ? (
            <span className="rounded bg-track px-1 py-0.25">{subagent.remoteChild.label}</span>
          ) : null}
          {retryLabel ? <span className="font-medium text-warning">{retryLabel}</span> : null}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2 text-2xs">
        {durationMs !== null ? (
          <span className="text-text-muted">{formatDuration(durationMs, messages)}</span>
        ) : null}
        <span className={`font-medium ${statusToneClass(subagent.status)}`}>
          {localizeStatus(subagent.status, gt)}
        </span>
        {navigable ? (
          <ChevronRightIcon className="size-3.5 text-text-muted" aria-hidden="true" />
        ) : null}
      </div>
    </>
  );
}

function SubagentsSection({
  subagentRows,
  isSubagentThread,
  onOpenChange,
  onSelectThread,
}: {
  readonly subagentRows: ComposerTelemetryDialogModel["subagentRows"];
  readonly isSubagentThread?: boolean | undefined;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSelectThread?:
    | ((threadId: ThreadId, environmentId?: EnvironmentId) => void)
    | undefined;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);

  if (isSubagentThread || subagentRows.length === 0) return null;

  const visibleRows = expanded ? subagentRows : subagentRows.slice(0, SUBAGENT_PREVIEW_LIMIT);
  const hiddenCount = Math.max(0, subagentRows.length - visibleRows.length);

  return (
    <section className="flex flex-col gap-2 rounded-xl border border-border/70 bg-muted/25 p-3.5 tabular-nums">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-text-primary">
          {gt("Subagents ({count})", { count: subagentRows.length })}
        </h3>
        {subagentRows.length > SUBAGENT_PREVIEW_LIMIT ? (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="cursor-pointer rounded text-2xs font-medium text-info hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
          >
            {expanded ? gt("Show less") : gt("Show {count} more", { count: hiddenCount })}
          </button>
        ) : null}
      </div>
      <div className="flex flex-col gap-1.5">
        {visibleRows.map(({ subagent, durationMs }) => {
          const targetThreadId = subagent.remoteChild?.threadId ?? subagent.childThreadId;
          const targetEnvironmentId = subagent.remoteChild?.environmentId;
          const canNavigate = targetThreadId !== null && onSelectThread !== undefined;

          if (canNavigate) {
            return (
              <button
                key={subagent.id}
                type="button"
                onClick={() => {
                  onOpenChange(false);
                  if (targetEnvironmentId !== undefined) {
                    onSelectThread(targetThreadId, targetEnvironmentId);
                  } else {
                    onSelectThread(targetThreadId);
                  }
                }}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/50 px-2.5 py-2 text-left transition-colors duration-150 hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60 motion-reduce:transition-none"
              >
                <SubagentRowContent subagent={subagent} durationMs={durationMs} navigable />
              </button>
            );
          }

          return (
            <div
              key={subagent.id}
              className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/50 px-2.5 py-2"
            >
              <SubagentRowContent subagent={subagent} durationMs={durationMs} navigable={false} />
            </div>
          );
        })}
      </div>
    </section>
  );
}

function anomalyKindLabel(kind: TelemetryAnomalyKind, gt: ReturnType<typeof useGT>): string {
  switch (kind) {
    case "error":
      return gt("Error");
    case "retry":
      return gt("Retry");
    case "tool_failure":
      return gt("Tool failure");
    case "interrupted":
      return gt("Interrupted");
    case "failed":
      return gt("Failed");
  }
}

function anomalyKindTone(kind: TelemetryAnomalyKind): string {
  if (kind === "error" || kind === "failed" || kind === "tool_failure") return "text-error";
  return "text-warning";
}

function AnomaliesSection({
  anomalies,
  now,
}: {
  readonly anomalies: ComposerTelemetryDialogModel["anomalies"];
  readonly now: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const kindOrder: readonly TelemetryAnomalyKind[] = [
    "error",
    "failed",
    "tool_failure",
    "retry",
    "interrupted",
  ];
  const nonZeroKinds = kindOrder.filter((kind) => anomalies.counts[kind] > 0);

  return (
    <section className="flex flex-col gap-2 rounded-xl border border-warning/35 bg-warning/5 p-3.5 tabular-nums">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-text-primary">{gt("Session anomalies")}</h3>
        {nonZeroKinds.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 text-2xs">
            {nonZeroKinds.map((kind) => (
              <span
                key={kind}
                className={`rounded-md bg-background/70 px-1.5 py-0.5 font-medium ${anomalyKindTone(kind)}`}
              >
                {`${anomalyKindLabel(kind, gt)} ${anomalies.counts[kind]}`}
              </span>
            ))}
          </div>
        ) : null}
      </div>

      {anomalies.items.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          {anomalies.items.map((item) => {
            const kindLabel = anomalyKindLabel(item.kind, gt);
            const titleText = item.title.trim() || kindLabel;
            const summaryText = item.message.trim();
            const showSummary = summaryText.length > 0 && summaryText !== titleText;
            const timeText = formatEpochRelative(item.atMs, now, messages);
            const turnText =
              item.turnOrdinal !== null
                ? gt("Turn {ordinal}", { ordinal: item.turnOrdinal })
                : null;
            const metaParts = [turnText, timeText].filter((part): part is string => part !== null);

            return (
              <div
                key={`${item.kind}:${item.turnOrdinal ?? ""}:${item.atMs ?? ""}:${item.message}`}
                className="flex flex-col gap-0.5 rounded-lg border border-border/60 bg-background/60 p-2 text-2xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 font-medium text-text-primary">
                    <span className={`font-semibold ${anomalyKindTone(item.kind)}`}>
                      {kindLabel}
                    </span>
                    {titleText !== kindLabel ? <span>{titleText}</span> : null}
                  </span>
                  {metaParts.length > 0 ? (
                    <span className="text-text-muted">{metaParts.join(" · ")}</span>
                  ) : null}
                </div>
                {showSummary ? <p className="text-text-muted">{summaryText}</p> : null}
              </div>
            );
          })}
        </div>
      ) : (
        <span className="text-2xs text-text-muted">
          {gt("No detailed anomaly records available.")}
        </span>
      )}
    </section>
  );
}

function TokenCompositionSection({
  dialogModel,
  totalTokensLabel,
  subagentCount,
  primaryCostLabel,
}: {
  readonly dialogModel: ComposerTelemetryDialogModel;
  readonly totalTokensLabel: string | null;
  readonly subagentCount: number;
  readonly primaryCostLabel: string | null;
}) {
  const gt = useGT();
  const { context, tokenBreakdown } = dialogModel;

  const rowLabel = (id: TokenBreakdownRow["id"]) => {
    switch (id) {
      case "cached_input":
        return gt("Cached input");
      case "uncached_input":
        return gt("Uncached input");
      case "output":
        return gt("Output & reasoning");
      case "main_thread":
        return gt("Main thread");
      case "subagents":
        return gt("Subagents");
    }
  };

  const usedWidthPct =
    context.hasWindow && context.maxTokens > 0 && context.usedTokens !== null
      ? Math.min(100, (context.usedTokens / context.maxTokens) * 100)
      : 0;
  const bufferWidthPct =
    context.hasWindow && context.maxTokens > 0
      ? Math.min(Math.max(0, 100 - usedWidthPct), (context.bufferTokens / context.maxTokens) * 100)
      : 0;

  return (
    <section className="flex flex-col gap-3 rounded-xl border border-border/70 bg-muted/25 p-3.5 tabular-nums">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-text-primary">
          {gt("Context & cumulative token usage")}
        </h3>
        <div className="flex items-center gap-2.5 text-xs">
          {primaryCostLabel !== null ? (
            <span className="rounded-md bg-background/70 px-1.5 py-0.5 font-medium text-text-primary">
              {primaryCostLabel}
            </span>
          ) : null}
          {totalTokensLabel ? (
            <span className="font-medium text-text-primary">{`${totalTokensLabel} tok`}</span>
          ) : null}
        </div>
      </div>

      {context.hasWindow && context.usedTokens !== null ? (
        <div className="flex flex-col gap-1.5 border-b border-border/60 pb-2.5">
          <div className="flex h-2 w-full overflow-hidden rounded-full bg-track">
            {usedWidthPct > 0 ? (
              <div
                className="h-full"
                style={{ width: `${usedWidthPct.toFixed(1)}%`, backgroundColor: context.fillColor }}
              />
            ) : null}
            {bufferWidthPct > 0 ? (
              <div
                className="h-full"
                style={{
                  width: `${bufferWidthPct.toFixed(1)}%`,
                  backgroundColor: "var(--text-faint)",
                }}
              />
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs text-text-muted">
            <span className="inline-flex items-center gap-1.5">
              <span
                className="size-2 rounded-full"
                style={{ backgroundColor: context.fillColor }}
              />
              {`${gt("Used")} ${formatCompactTokenCount(context.usedTokens)}`}
            </span>
            {context.effectiveCompactAt !== null ? (
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-muted-foreground/40" />
                {context.autoCompactSourceLabel !== null
                  ? gt("Auto-compact at {compactAt} ({source})", {
                      compactAt: formatCompactTokenCount(context.effectiveCompactAt),
                      source: context.autoCompactSourceLabel,
                    })
                  : gt("Auto-compact at {compactAt}", {
                      compactAt: formatCompactTokenCount(context.effectiveCompactAt),
                    })}
              </span>
            ) : null}
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2 rounded-full bg-track" />
              {`${gt("Free space")} ${formatCompactTokenCount(context.freeTokens)}`}
            </span>
            <span className="inline-flex items-center gap-1.5">
              {gt("Model max {max}", { max: formatCompactTokenCount(context.maxTokens) })}
            </span>
          </div>
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        {tokenBreakdown.rows.map((row) => (
          <TokenBarRow key={row.id} label={rowLabel(row.id)} row={row} />
        ))}
      </div>

      {tokenBreakdown.showSubagentSplit ? (
        <div className="flex flex-col gap-2 border-t border-border/60 pt-2.5">
          {tokenBreakdown.ownershipRows.map((row) => (
            <TokenBarRow
              key={row.id}
              label={rowLabel(row.id)}
              row={row}
              sublabel={
                row.id === "subagents" && subagentCount > 0
                  ? gt("{count, plural, one {{count} subagent} other {{count} subagents}}", {
                      count: subagentCount,
                    })
                  : undefined
              }
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}

function KpiSummaryGrid({
  dialogModel,
  model,
  isSubagentThread,
  cacheSavingsLabel,
}: {
  readonly dialogModel: ComposerTelemetryDialogModel;
  readonly model: ComposerTelemetryDialogLogicInput["model"];
  readonly isSubagentThread?: boolean | undefined;
  readonly cacheSavingsLabel: string | null;
}) {
  const gt = useGT();
  const { context } = dialogModel;
  const turnStepsLabel = model.showTurnSteps
    ? gt(
        "{turnCount, plural, one {{turnCount} turn} other {{turnCount} turns}} {stepCount, plural, one {{stepCount} step} other {{stepCount} steps}}",
        { turnCount: model.turnCount, stepCount: model.stepCount },
      )
    : "–";

  return (
    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
      <div className="flex flex-col gap-1 rounded-xl border border-border/70 bg-muted/25 p-3.5 tabular-nums">
        <span className="text-2xs text-text-muted">{gt("Turns / steps")}</span>
        <span className="text-sm font-semibold text-text-primary">{turnStepsLabel}</span>
        {model.subagentCount > 0 ? (
          <span className="text-2xs text-text-muted">
            {gt("{count, plural, one {{count} subagent} other {{count} subagents}}", {
              count: model.subagentCount,
            })}
          </span>
        ) : isSubagentThread ? (
          <span className="text-2xs text-text-muted">{gt("Subagent thread")}</span>
        ) : null}
      </div>

      <div className="flex flex-col gap-1.5 rounded-xl border border-border/70 bg-muted/25 p-3.5 tabular-nums">
        <span className="text-2xs text-text-muted">{gt("Context usage")}</span>
        {context.hasWindow && context.usedTokens !== null ? (
          <>
            <span className={`text-sm font-semibold ${toneTextClass(context.tone)}`}>
              {`${formatCompactTokenCount(context.usedTokens)} / ${formatCompactTokenCount(context.compactBudgetTokens)}`}
            </span>
            <div className="flex items-center gap-1.5">
              <div className="h-1 flex-1 overflow-hidden rounded-full bg-track">
                {context.compactRatio > 0 ? (
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${(context.compactRatio * 100).toFixed(1)}%`,
                      backgroundColor: context.fillColor,
                    }}
                  />
                ) : null}
              </div>
              <span className={`text-2xs font-medium ${toneTextClass(context.tone)}`}>
                {`(${context.compactPrecisePercentLabel})`}
              </span>
            </div>
            {context.effectiveCompactAt !== null ? (
              <span className="text-2xs text-text-muted">
                {context.autoCompactSourceLabel !== null
                  ? gt("{source} · Model max {max}", {
                      source: context.autoCompactSourceLabel,
                      max: formatCompactTokenCount(context.maxTokens),
                    })
                  : gt("Model max {max}", {
                      max: formatCompactTokenCount(context.maxTokens),
                    })}
              </span>
            ) : null}
          </>
        ) : context.hasUsedOnly && context.usedTokens !== null ? (
          <span className="text-sm font-semibold text-text-primary">
            {formatCompactTokenCount(context.usedTokens)}
          </span>
        ) : context.isCompactedPending ? (
          <>
            <span className="text-sm font-semibold text-text-primary">
              {context.compactBudgetTokens > 0
                ? `${gt("Compacted")} / ${formatCompactTokenCount(context.compactBudgetTokens)}`
                : gt("Compacted")}
            </span>
            {context.effectiveCompactAt !== null ? (
              <span className="text-2xs text-text-muted">
                {context.autoCompactSourceLabel !== null
                  ? gt("{source} · Model max {max}", {
                      source: context.autoCompactSourceLabel,
                      max: formatCompactTokenCount(context.maxTokens),
                    })
                  : gt("Model max {max}", {
                      max: formatCompactTokenCount(context.maxTokens),
                    })}
              </span>
            ) : null}
            <span className="text-2xs text-text-muted">{gt("Waiting for next reply")}</span>
          </>
        ) : (
          <span className="text-sm font-semibold text-text-primary">–</span>
        )}
      </div>

      <div className="flex flex-col gap-1 rounded-xl border border-border/70 bg-muted/25 p-3.5 tabular-nums">
        <span className="text-2xs text-text-muted">{gt("Cache hit rate")}</span>
        <span className="text-sm font-semibold text-info">
          {dialogModel.cacheHitRateLabel ?? "–"}
        </span>
        {model.totalCachedInputTokens > 0 ? (
          <span className="text-2xs text-text-muted">
            {gt("{count} cached", { count: formatCompactTokenCount(model.totalCachedInputTokens) })}
          </span>
        ) : null}
        {cacheSavingsLabel !== null ? (
          <span className="text-2xs font-medium text-emerald-accent">
            {gt("Saved {amount}", { amount: cacheSavingsLabel })}
          </span>
        ) : null}
      </div>

      <div className="flex flex-col gap-1 rounded-xl border border-border/70 bg-muted/25 p-3.5 tabular-nums">
        <span className="text-2xs text-text-muted">{gt("Generation speed")}</span>
        <span className="text-sm font-semibold text-text-primary">
          {model.tokensPerSecondLabel !== null ? `${model.tokensPerSecondLabel} tok/s` : "–"}
        </span>
        {model.outputDurationSecondsLabel !== null ? (
          <span className="text-2xs text-text-muted">
            {gt("Decode time {duration}", { duration: model.outputDurationSecondsLabel })}
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function ComposerTelemetryDialog({
  open,
  onOpenChange,
  activeModelLabel,
  onSelectThread,
  ...logicInput
}: ComposerTelemetryDialogProps) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const [anomaliesExpanded, setAnomaliesExpanded] = useState(false);

  const { model, isSubagentThread } = logicInput;
  const dialogModel = deriveComposerTelemetryDialogModel({
    ...logicInput,
    resolveMessage: messages,
  });

  const { anomalies, cost } = dialogModel;
  const totalAnomalies = Math.max(
    anomalies.items.length,
    Object.values(anomalies.counts).reduce((sum, count) => sum + count, 0),
  );
  const hasHardFailure =
    anomalies.counts.error > 0 || anomalies.counts.failed > 0 || anomalies.counts.tool_failure > 0;

  const primaryCostLabel =
    cost.reported != null && Number.isFinite(cost.reported.amount)
      ? formatReportedCost(cost.reported, locale)
      : cost.estimatedCostUsd !== null && Number.isFinite(cost.estimatedCostUsd)
        ? gt("Est. {amount}", { amount: formatUsd(cost.estimatedCostUsd, locale) })
        : null;
  const cacheSavingsLabel =
    cost.cacheSavingsUsd !== null &&
    Number.isFinite(cost.cacheSavingsUsd) &&
    cost.cacheSavingsUsd > 0
      ? formatUsd(cost.cacheSavingsUsd, locale)
      : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2 pe-8">
            <DialogTitle>{gt("Session telemetry")}</DialogTitle>
            {totalAnomalies === 0 && logicInput.historyIncomplete ? null : totalAnomalies === 0 ? (
              <Badge variant="success" size="sm">
                <CheckCircle2Icon aria-hidden="true" />
                {gt("Healthy · No tool failures or retries")}
              </Badge>
            ) : (
              <Badge
                variant={hasHardFailure ? "error" : "warning"}
                size="sm"
                render={
                  <button
                    type="button"
                    aria-expanded={anomaliesExpanded}
                    onClick={() => setAnomaliesExpanded((prev) => !prev)}
                  />
                }
              >
                <AlertTriangleIcon aria-hidden="true" />
                {gt("{count, plural, one {{count} issue} other {{count} issues}}", {
                  count: totalAnomalies,
                })}
                {anomaliesExpanded ? (
                  <ChevronDownIcon aria-hidden="true" />
                ) : (
                  <ChevronRightIcon aria-hidden="true" />
                )}
              </Badge>
            )}
          </div>
          <DialogDescription>
            {logicInput.historyIncomplete
              ? gt("Health, timing and details only cover loaded history.")
              : gt("Live token accounting, context budget, provider quotas, and tool activity.")}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          {anomaliesExpanded && totalAnomalies > 0 ? (
            <AnomaliesSection anomalies={anomalies} now={logicInput.now} />
          ) : null}

          <KpiSummaryGrid
            dialogModel={dialogModel}
            model={model}
            isSubagentThread={isSubagentThread}
            cacheSavingsLabel={cacheSavingsLabel}
          />

          <TokenCompositionSection
            dialogModel={dialogModel}
            totalTokensLabel={model.totalTokensLabel}
            subagentCount={model.subagentCount}
            primaryCostLabel={primaryCostLabel}
          />

          <TimingBreakdownSection timing={dialogModel.timing} />

          <TurnTrendsSection turnTrends={dialogModel.turnTrends} />

          <UsageLimitsSection
            usageLimits={dialogModel.usageLimits}
            activeModelLabel={activeModelLabel}
          />

          <div className="grid grid-cols-1 items-start gap-2.5 sm:grid-cols-2">
            <ToolDistributionCard buckets={dialogModel.toolDistribution} />
            <SkillsCompactionCard
              compactionCount={model.compactionCount}
              skillsAndCompaction={dialogModel.skillsAndCompaction}
              compactionHistory={dialogModel.compactionHistory}
              skillRows={dialogModel.skillRows}
              context={dialogModel.context}
              now={logicInput.now}
            />
          </div>

          <SubagentsSection
            subagentRows={dialogModel.subagentRows}
            isSubagentThread={isSubagentThread}
            onOpenChange={onOpenChange}
            onSelectThread={onSelectThread}
          />
        </DialogPanel>

        <DialogFooter>
          <div className="flex w-full flex-wrap items-center justify-between gap-2 text-2xs text-text-muted tabular-nums">
            <span>{gt("Press Esc to close")}</span>
            <span>
              {gt("Input {input} · Cached {cached} · Output {output}", {
                input: model.totalInputTokens.toLocaleString(),
                cached: model.totalCachedInputTokens.toLocaleString(),
                output: model.totalOutputTokens.toLocaleString(),
              })}
            </span>
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
