import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { formatCompactTokenCount } from "../composerTelemetry.logic";
import type {
  ComposerTelemetryDialogModel,
  TelemetryJumpTarget,
  TokenBreakdownRow,
} from "../composerTelemetryDialog.logic";
import { TelemetryTurnTrendsChart } from "./TelemetryTurnTrendsChart";
import { formatCompactDuration, isJumpTargetActionable, UNAVAILABLE_DASH } from "./telemetryFormat";

interface TelemetryOverviewTabProps {
  readonly viewModel: ComposerTelemetryDialogModel;
  readonly onJumpToTarget?: ((target: TelemetryJumpTarget) => void) | undefined;
}

const TOKEN_BAR_SHADES: Record<string, string> = {
  cached_input: "bg-text-primary/75",
  uncached_input: "bg-text-muted/50",
  output: "bg-text-faint/35",
};

function tokenRowLabel(id: TokenBreakdownRow["id"], gt: ReturnType<typeof useGT>): string {
  switch (id) {
    case "cached_input":
      return gt("Cached");
    case "uncached_input":
      return gt("Uncached");
    case "output":
      return gt("Output");
    case "main_thread":
      return gt("Main thread");
    case "subagents":
      return gt("Subagents");
  }
}

export function TelemetryOverviewTab({ viewModel, onJumpToTarget }: TelemetryOverviewTabProps) {
  const gt = useGT();
  const messages = useMessages();
  const [topMode, setTopMode] = useState<"slowest" | "tokens">("slowest");

  const { tokenBreakdown, timing, turnTrends, topSlowSteps, topTokenSteps } = viewModel;
  const outputMs = Math.max(0, timing.outputMs ?? 0);
  const toolMs = Math.max(0, timing.toolMs ?? 0);
  const otherMs = Math.max(0, timing.otherMs ?? 0);
  const totalTimingMs = outputMs + toolMs + otherMs;

  const timingSegments = [
    { id: "model", label: gt("Model"), ms: outputMs, barClass: "bg-text-primary/75" },
    { id: "tools", label: gt("Tools"), ms: toolMs, barClass: "bg-text-muted/50" },
    {
      id: "other",
      label: gt("Approvals & subagents"),
      ms: otherMs,
      barClass: "bg-text-faint/35",
    },
  ] as const;

  const hasTokens = tokenBreakdown.totalTokens > 0;
  const hasTiming = totalTimingMs > 0;
  const hasTrends = turnTrends.length >= 2;
  const hasTopSteps = topSlowSteps.length > 0 || topTokenSteps.length > 0;
  const activeSteps = topMode === "slowest" ? topSlowSteps : topTokenSteps;

  if (!hasTokens && !hasTiming && !hasTrends && !hasTopSteps) {
    return <p className="py-6 text-xs text-text-muted">{gt("No turn activity recorded yet")}</p>;
  }

  return (
    <div className="divide-y divide-hairline">
      {hasTokens ? (
        <section data-slot="telemetry-token-composition" className="space-y-2 py-4 first:pt-1">
          <div className="flex items-center justify-between gap-2 text-xs">
            <h3 className="font-medium text-text-primary">{gt("Token composition")}</h3>
            <span className="font-medium tabular-nums text-text-primary">
              {gt("{total} total", { total: formatCompactTokenCount(tokenBreakdown.totalTokens) })}
            </span>
          </div>
          <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-track">
            {tokenBreakdown.rows.map((row) =>
              row.percent > 0 ? (
                <div
                  key={row.id}
                  className={cn("h-full", TOKEN_BAR_SHADES[row.id] ?? "bg-text-muted/50")}
                  style={{ width: `${row.percent.toFixed(1)}%` }}
                />
              ) : null,
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs tabular-nums text-text-muted">
            {tokenBreakdown.rows.map((row) => (
              <span key={row.id} className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-2 rounded-full",
                    TOKEN_BAR_SHADES[row.id] ?? "bg-text-muted/50",
                  )}
                />
                <span>{tokenRowLabel(row.id, gt)}</span>
                <span className="font-medium text-text-primary">{row.percentLabel}</span>
              </span>
            ))}
          </div>
        </section>
      ) : null}

      {hasTiming ? (
        <section data-slot="telemetry-time-breakdown" className="space-y-2 py-4 first:pt-1">
          <h3 className="text-xs font-medium text-text-primary">{gt("Time breakdown")}</h3>
          <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-track">
            {timingSegments.map((seg) =>
              seg.ms > 0 ? (
                <div
                  key={seg.id}
                  className={cn("h-full", seg.barClass)}
                  style={{ width: `${((seg.ms / totalTimingMs) * 100).toFixed(1)}%` }}
                />
              ) : null,
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs tabular-nums text-text-muted">
            {timingSegments.map((seg) => {
              const share = Math.round((seg.ms / totalTimingMs) * 100);
              return (
                <span key={seg.id} className="inline-flex items-center gap-1.5">
                  <span aria-hidden="true" className={cn("size-2 rounded-full", seg.barClass)} />
                  <span>{seg.label}</span>
                  <span className="font-medium text-text-primary">
                    {formatCompactDuration(seg.ms, messages)}
                  </span>
                  <span>{`(${share}%)`}</span>
                </span>
              );
            })}
          </div>
        </section>
      ) : null}

      {hasTrends ? (
        <TelemetryTurnTrendsChart turnTrends={turnTrends} onJumpToTarget={onJumpToTarget} />
      ) : null}

      {hasTopSteps ? (
        <section data-slot="telemetry-top-steps" className="space-y-2 py-4 first:pt-1">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-medium text-text-primary">{gt("Top 5 steps")}</h3>
            <div className="inline-flex items-center rounded-md bg-track p-0.5 text-2xs">
              <button
                type="button"
                aria-pressed={topMode === "slowest"}
                onClick={() => setTopMode("slowest")}
                className={cn(
                  "cursor-pointer rounded-sm px-2 py-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60",
                  topMode === "slowest"
                    ? "bg-float-pill font-medium text-text-primary"
                    : "text-text-muted hover:text-text-primary",
                )}
              >
                {gt("Slowest")}
              </button>
              <button
                type="button"
                aria-pressed={topMode === "tokens"}
                onClick={() => setTopMode("tokens")}
                className={cn(
                  "cursor-pointer rounded-sm px-2 py-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60",
                  topMode === "tokens"
                    ? "bg-float-pill font-medium text-text-primary"
                    : "text-text-muted hover:text-text-primary",
                )}
              >
                {gt("Most tokens")}
              </button>
            </div>
          </div>
          <ul className="divide-y divide-hairline">
            {activeSteps.slice(0, 5).map((step) => {
              const canJump =
                onJumpToTarget !== undefined && isJumpTargetActionable(step.jumpTarget);
              const content = (
                <span className="flex w-full items-center gap-3 text-xs tabular-nums">
                  <span className="w-9 shrink-0 text-text-faint">{`#${step.stepOrdinal}`}</span>
                  <span
                    className={cn(
                      "shrink-0 font-medium",
                      step.failed ? "text-error" : "text-text-primary",
                    )}
                  >
                    {step.toolName}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-text-muted">
                    {step.detailLabel || UNAVAILABLE_DASH}
                  </span>
                  <span className="shrink-0 text-text-secondary">
                    {formatCompactDuration(step.durationMs, messages)}
                  </span>
                  <span className="w-16 shrink-0 text-right text-text-muted">
                    {step.estimatedTokens > 0
                      ? `~${formatCompactTokenCount(step.estimatedTokens)}`
                      : UNAVAILABLE_DASH}
                  </span>
                </span>
              );
              return (
                <li key={step.itemId} className="py-1.5">
                  {canJump ? (
                    <button
                      type="button"
                      onClick={() => onJumpToTarget(step.jumpTarget)}
                      className="flex w-full cursor-pointer items-center rounded-md px-1 py-0.5 text-left transition-colors hover:bg-track/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
                    >
                      {content}
                    </button>
                  ) : (
                    <div className="px-1 py-0.5">{content}</div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
