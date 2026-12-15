import { useGT, useMessages } from "gt-react";

import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import type { ComposerTelemetryModel } from "../composerTelemetry.logic";
import type { ComposerTelemetryDialogModel } from "../composerTelemetryDialog.logic";
import { formatCompactDuration, toneTextClass, UNAVAILABLE_DASH } from "./telemetryFormat";

interface TelemetryMetricStripProps {
  readonly viewModel: ComposerTelemetryDialogModel;
  readonly model: ComposerTelemetryModel;
}

interface MetricCellProps {
  readonly label?: string | undefined;
  readonly value: string;
  readonly valueClassName?: string | undefined;
  readonly tooltip: string | null;
}

function MetricCell({ label, value, valueClassName, tooltip }: MetricCellProps) {
  const content = (
    <span className="inline-flex items-baseline gap-1.5 text-xs tabular-nums">
      {label ? <span className="text-text-muted">{label}</span> : null}
      <span className={cn("text-sm font-medium text-text-primary", valueClassName)}>{value}</span>
    </span>
  );
  if (!tooltip) return content;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            className="inline-flex cursor-default rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
          />
        }
      >
        {content}
      </TooltipTrigger>
      <TooltipPopup side="bottom">
        <span className="text-2xs tabular-nums">{tooltip}</span>
      </TooltipPopup>
    </Tooltip>
  );
}

export function TelemetryMetricStrip({ viewModel, model }: TelemetryMetricStripProps) {
  const gt = useGT();
  const messages = useMessages();
  const { metricStrip, context, header } = viewModel;

  const turnStepValue =
    metricStrip.turnCount > 0 || metricStrip.stepCount > 0
      ? gt(
          "{turnCount, plural, one {{turnCount} turn} other {{turnCount} turns}} · {stepCount, plural, one {{stepCount} step} other {{stepCount} steps}}",
          {
            turnCount: metricStrip.turnCount,
            stepCount: metricStrip.stepCount,
          },
        )
      : UNAVAILABLE_DASH;
  const turnStepTooltip =
    header.loadedTurnCount < header.totalTurnCount
      ? gt("Loaded {loaded} of {total} turns", {
          loaded: header.loadedTurnCount,
          total: header.totalTurnCount,
        })
      : null;

  const contextValue = metricStrip.isCompactedPending
    ? gt("Compacted")
    : metricStrip.contextPercent !== null && Number.isFinite(metricStrip.contextPercent)
      ? `${Math.round(metricStrip.contextPercent)}%`
      : UNAVAILABLE_DASH;
  const contextTooltip =
    context.hasWindow && context.usedTokens !== null
      ? context.description.summaryTooltip
      : context.isCompactedPending
        ? context.description.pendingLimitCaption !== null
          ? `${gt("Context usage updates after the next reply.")} · ${context.description.pendingLimitCaption}`
          : gt("Context usage updates after the next reply.")
        : null;

  const cacheValue = metricStrip.cacheHitRateLabel ?? UNAVAILABLE_DASH;
  const cacheTooltip =
    model.totalInputTokens > 0
      ? gt("{cached} cached / {total} input tokens", {
          cached: model.totalCachedInputTokens.toLocaleString(),
          total: model.totalInputTokens.toLocaleString(),
        })
      : null;

  const speedValue =
    metricStrip.tokensPerSecondLabel !== null
      ? gt("{rate} tok/s", { rate: metricStrip.tokensPerSecondLabel })
      : UNAVAILABLE_DASH;
  const speedTooltip =
    model.outputDurationSecondsLabel !== null
      ? gt("{tokens} output tokens over {duration}", {
          tokens: model.timedOutputTokens.toLocaleString(),
          duration: model.outputDurationSecondsLabel,
        })
      : null;

  const durationValue = formatCompactDuration(metricStrip.totalDurationMs, messages);

  return (
    <div
      data-slot="telemetry-metric-strip"
      className="grid grid-cols-2 gap-x-4 gap-y-2 border-y border-hairline px-6 py-2.5 sm:flex sm:flex-wrap sm:items-center sm:gap-x-3 sm:gap-y-1.5"
    >
      <MetricCell value={turnStepValue} tooltip={turnStepTooltip} />
      <span aria-hidden="true" className="hidden h-3.5 w-px bg-hairline sm:block" />
      <MetricCell
        label={gt("Context")}
        value={contextValue}
        valueClassName={context.hasWindow ? toneTextClass(context.tone) : undefined}
        tooltip={contextTooltip}
      />
      <span aria-hidden="true" className="hidden h-3.5 w-px bg-hairline sm:block" />
      <MetricCell label={gt("Cache hit")} value={cacheValue} tooltip={cacheTooltip} />
      <span aria-hidden="true" className="hidden h-3.5 w-px bg-hairline sm:block" />
      <MetricCell value={speedValue} tooltip={speedTooltip} />
      <span aria-hidden="true" className="hidden h-3.5 w-px bg-hairline sm:block" />
      <MetricCell label={gt("Duration")} value={durationValue} tooltip={null} />
    </div>
  );
}
