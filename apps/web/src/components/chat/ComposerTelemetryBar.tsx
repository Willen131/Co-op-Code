import type {
  EnvironmentId,
  OrchestrationV2Subagent,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderSkill,
  ThreadId,
  UsageLimitSourceSnapshots,
} from "@coop-code/contracts";
import { useGT, useMessages } from "gt-react";
import { DatabaseIcon, GaugeIcon } from "lucide-react";
import { memo, useState } from "react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  deriveComposerTelemetry,
  formatCompactTokenCount,
  type ComposerTelemetryInput,
} from "./composerTelemetry.logic";
import { ComposerTelemetryDialog } from "./ComposerTelemetryDialog";
import type {
  TelemetryDialogContextWindow,
  TelemetryDialogTurnItem,
} from "./composerTelemetryDialog.logic";
import { formatAutoCompactThresholdSourceLabel } from "./threadDetailsContext.logic";

const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export interface ComposerTelemetryBarProps extends Omit<
  ComposerTelemetryInput,
  "contextWindow" | "turnItems"
> {
  readonly turnItems?: ReadonlyArray<TelemetryDialogTurnItem> | undefined;
  readonly historyIncomplete?: boolean | undefined;
  readonly contextWindow?: TelemetryDialogContextWindow | null | undefined;
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent> | undefined;
  readonly activeProviderInstanceId?: ProviderInstanceId | null | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
  readonly activeModelLabel?: string | null | undefined;
  readonly skills?: ReadonlyArray<ServerProviderSkill> | undefined;
  readonly modelMaxContextTokens?: number | null | undefined;
  readonly presetMaxContextTokens?: number | null | undefined;
  readonly onSelectThread?:
    | ((threadId: ThreadId, environmentId?: EnvironmentId) => void)
    | undefined;
}

export const ComposerTelemetryBar = memo(function ComposerTelemetryBar(
  props: ComposerTelemetryBarProps,
) {
  const gt = useGT();
  const messages = useMessages();
  const [dialogOpenedAt, setDialogOpenedAt] = useState<number | null>(null);

  const model = deriveComposerTelemetry({
    telemetry: props.telemetry,
    providerTurns: props.providerTurns,
    turnItems: props.turnItems,
    liveTokenUsage: props.liveTokenUsage,
    isSubagentThread: props.isSubagentThread,
    contextWindow: props.contextWindow,
    postCompactionPending: props.postCompactionPending,
    modelMaxContextTokens: props.modelMaxContextTokens,
    presetMaxContextTokens: props.presetMaxContextTokens,
  });

  if (!model.visible) {
    return null;
  }

  const hasSpeedSegment = model.showTurnSteps || model.tokensPerSecondLabel !== null;
  const hasUsageSegment = model.totalTokensLabel !== null || model.cacheHitRateLabel !== null;
  const hasTooltipDetails =
    model.totalInputTokens > 0 ||
    model.totalCachedInputTokens > 0 ||
    model.totalOutputTokens > 0 ||
    model.outputDurationSecondsLabel !== null ||
    model.contextUsage !== null ||
    model.contextUsedOnlyTokens !== null ||
    model.postCompactionPending !== null;

  const turnStepsLabel = model.showTurnSteps
    ? gt(
        "{turnCount, plural, one {{turnCount} turn} other {{turnCount} turns}} {stepCount, plural, one {{stepCount} step} other {{stepCount} steps}}",
        { turnCount: model.turnCount, stepCount: model.stepCount },
      )
    : null;
  const cacheLabel =
    model.cacheHitRateLabel !== null ? gt("Cache {rate}", { rate: model.cacheHitRateLabel }) : null;

  const ringDashOffset =
    model.contextUsage !== null ? RING_CIRCUMFERENCE * (1 - model.contextUsage.ratio) : 0;

  const contextLabelClassName =
    model.contextUsage?.tone === "critical"
      ? "font-semibold text-error"
      : model.contextUsage?.tone === "warning"
        ? "font-medium text-warning"
        : undefined;

  const segments = (
    <>
      {hasSpeedSegment ? (
        <span className="inline-flex items-center gap-1">
          <GaugeIcon className="size-3 shrink-0 opacity-75" aria-hidden="true" />
          {turnStepsLabel !== null ? <span>{turnStepsLabel}</span> : null}
          {turnStepsLabel !== null && model.tokensPerSecondLabel !== null ? (
            <span aria-hidden="true">·</span>
          ) : null}
          {model.tokensPerSecondLabel !== null ? (
            <span>{`${model.tokensPerSecondLabel} tok/s`}</span>
          ) : null}
        </span>
      ) : null}
      {hasUsageSegment ? (
        <span className="inline-flex items-center gap-1">
          <DatabaseIcon className="size-3 shrink-0 opacity-75" aria-hidden="true" />
          {model.totalTokensLabel !== null ? <span>{`${model.totalTokensLabel} tok`}</span> : null}
          {model.totalTokensLabel !== null && cacheLabel !== null ? (
            <span aria-hidden="true">·</span>
          ) : null}
          {cacheLabel !== null ? <span>{cacheLabel}</span> : null}
        </span>
      ) : null}
      {model.contextUsage !== null ? (
        <span className="inline-flex items-center gap-1">
          <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3.5 shrink-0">
            <circle
              cx={8}
              cy={8}
              r={RING_RADIUS}
              fill="none"
              stroke="var(--bg-track)"
              strokeWidth={2}
            />
            {model.contextUsage.ratio > 0 ? (
              <circle
                cx={8}
                cy={8}
                r={RING_RADIUS}
                fill="none"
                stroke={model.contextUsage.fillColor}
                strokeWidth={2}
                strokeLinecap="round"
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={ringDashOffset}
                transform="rotate(-90 8 8)"
              />
            ) : null}
          </svg>
          <span className={contextLabelClassName}>{model.contextUsage.label}</span>
        </span>
      ) : model.contextUsedOnlyLabel !== null ? (
        <span className="inline-flex items-center gap-1">
          {gt("Context {count}", { count: model.contextUsedOnlyLabel })}
        </span>
      ) : model.postCompactionPending !== null ? (
        <span className="inline-flex items-center gap-1">
          <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3.5 shrink-0">
            <circle
              cx={8}
              cy={8}
              r={RING_RADIUS}
              fill="none"
              stroke="var(--bg-track)"
              strokeWidth={2}
            />
          </svg>
          <span>{gt("Compacted")}</span>
        </span>
      ) : null}
      {model.compactionCount > 0 ? (
        <span className="inline-flex items-center rounded-md bg-warning/15 px-1.5 py-0.5 font-medium text-warning">
          {gt("Compacted {count}x", { count: model.compactionCount })}
        </span>
      ) : null}
    </>
  );

  const triggerClassName =
    "-mx-1 inline-flex max-w-full cursor-pointer flex-wrap items-center gap-x-3 gap-y-0.5 rounded-md px-1 py-0.5 text-left text-2xs leading-4 text-text-muted tabular-nums transition-colors duration-150 hover:text-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60 motion-reduce:transition-none";

  const openDialog = () => setDialogOpenedAt(Date.now());

  return (
    <div
      data-slot="composer-telemetry-bar"
      aria-label={gt("Session telemetry")}
      className="mt-1.5 flex w-full items-center px-3 select-none"
    >
      {hasTooltipDetails ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-haspopup="dialog"
                onClick={openDialog}
                className={triggerClassName}
              />
            }
          >
            {segments}
          </TooltipTrigger>
          <TooltipPopup side="top">
            <div className="grid grid-cols-[auto_auto] gap-x-4 gap-y-1 py-0.5 text-2xs tabular-nums">
              {model.totalInputTokens > 0 ? (
                <>
                  <span className="text-text-muted">{gt("Input tokens")}</span>
                  <span className="text-right font-medium">
                    {model.totalInputTokens.toLocaleString()}
                  </span>
                </>
              ) : null}
              {model.totalCachedInputTokens > 0 ? (
                <>
                  <span className="text-text-muted">{gt("Cached input")}</span>
                  <span className="text-right font-medium">
                    {model.cacheHitRateLabel !== null
                      ? `${model.totalCachedInputTokens.toLocaleString()} (${model.cacheHitRateLabel})`
                      : model.totalCachedInputTokens.toLocaleString()}
                  </span>
                </>
              ) : null}
              {model.totalOutputTokens > 0 ? (
                <>
                  <span className="text-text-muted">{gt("Output tokens")}</span>
                  <span className="text-right font-medium">
                    {model.totalOutputTokens.toLocaleString()}
                  </span>
                </>
              ) : null}
              {model.outputDurationSecondsLabel !== null ? (
                <>
                  <span className="text-text-muted">{gt("Decode time")}</span>
                  <span className="text-right font-medium">{model.outputDurationSecondsLabel}</span>
                </>
              ) : null}
              {model.contextUsage !== null ? (
                <>
                  <span className="text-text-muted">{gt("Context window")}</span>
                  <span className="text-right font-medium">
                    {model.contextUsage.effectiveCompactAt !== null
                      ? (() => {
                          const sourceLabel = formatAutoCompactThresholdSourceLabel(
                            model.contextUsage.autoCompactThresholdSource,
                            messages,
                          );
                          const used = formatCompactTokenCount(model.contextUsage.usedTokens);
                          const compactAt = formatCompactTokenCount(
                            model.contextUsage.effectiveCompactAt,
                          );
                          const modelMax = formatCompactTokenCount(model.contextUsage.maxTokens);
                          return sourceLabel !== null
                            ? gt(
                                "{used} / {compactAt} (auto-compact, {source}) · Model max {modelMax}",
                                { used, compactAt, source: sourceLabel, modelMax },
                              )
                            : gt("{used} / {compactAt} (auto-compact) · Model max {modelMax}", {
                                used,
                                compactAt,
                                modelMax,
                              });
                        })()
                      : `${formatCompactTokenCount(model.contextUsage.usedTokens)} / ${formatCompactTokenCount(model.contextUsage.maxTokens)} (${model.contextUsage.label})`}
                  </span>
                </>
              ) : model.contextUsedOnlyTokens !== null ? (
                <>
                  <span className="text-text-muted">{gt("Context window")}</span>
                  <span className="text-right font-medium">
                    {model.contextUsedOnlyTokens.toLocaleString()}
                  </span>
                </>
              ) : model.postCompactionPending !== null ? (
                <>
                  <span className="text-text-muted">{gt("Context window")}</span>
                  <span className="flex flex-col items-end gap-0.5 text-right font-medium">
                    <span>{gt("Context usage updates after the next reply.")}</span>
                    {model.postCompactionPending.effectiveCompactAt !== null &&
                    model.postCompactionPending.maxTokens !== null ? (
                      <span className="font-normal text-text-muted">
                        {(() => {
                          const sourceLabel = formatAutoCompactThresholdSourceLabel(
                            model.postCompactionPending.autoCompactThresholdSource,
                            messages,
                          );
                          const compactAt = formatCompactTokenCount(
                            model.postCompactionPending.effectiveCompactAt,
                          );
                          const max = formatCompactTokenCount(
                            model.postCompactionPending.maxTokens,
                          );
                          return sourceLabel !== null
                            ? gt("Auto-compact at {compactAt} ({source}) · Model max {max}", {
                                compactAt,
                                source: sourceLabel,
                                max,
                              })
                            : gt("Auto-compact at {compactAt} · Model max {max}", {
                                compactAt,
                                max,
                              });
                        })()}
                      </span>
                    ) : model.postCompactionPending.maxTokens !== null ? (
                      <span className="font-normal text-text-muted">
                        {gt("Limit {max}", {
                          max: formatCompactTokenCount(model.postCompactionPending.maxTokens),
                        })}
                      </span>
                    ) : null}
                    {model.postCompactionPending.beforeTokenCount !== null ? (
                      <span className="font-normal text-text-muted">
                        {gt("Before {before}", {
                          before: formatCompactTokenCount(
                            model.postCompactionPending.beforeTokenCount,
                          ),
                        })}
                      </span>
                    ) : null}
                  </span>
                </>
              ) : null}
            </div>
          </TooltipPopup>
        </Tooltip>
      ) : (
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={openDialog}
          className={triggerClassName}
        >
          {segments}
        </button>
      )}
      {dialogOpenedAt !== null ? (
        <ComposerTelemetryDialog
          historyIncomplete={props.historyIncomplete}
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setDialogOpenedAt(null);
          }}
          telemetry={props.telemetry}
          providerTurns={props.providerTurns}
          model={model}
          isSubagentThread={props.isSubagentThread}
          contextWindow={props.contextWindow}
          postCompactionPending={props.postCompactionPending}
          modelMaxContextTokens={props.modelMaxContextTokens}
          presetMaxContextTokens={props.presetMaxContextTokens}
          turnItems={props.turnItems}
          subagents={props.subagents}
          activeProviderInstanceId={props.activeProviderInstanceId}
          providers={props.providers}
          usageLimitSources={props.usageLimitSources}
          activeModelLabel={props.activeModelLabel}
          skills={props.skills}
          onSelectThread={props.onSelectThread}
          now={dialogOpenedAt}
        />
      ) : null}
    </div>
  );
});
