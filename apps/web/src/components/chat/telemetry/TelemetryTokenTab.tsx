import { formatUsd } from "@coop-code/shared/usageFormat";
import { useGT, useLocale } from "gt-react";

import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { formatCompactTokenCount, type ComposerTelemetryModel } from "../composerTelemetry.logic";
import type { ComposerTelemetryDialogModel } from "../composerTelemetryDialog.logic";
import { formatReportedCost, toneTextClass, UNAVAILABLE_DASH } from "./telemetryFormat";

interface TelemetryTokenTabProps {
  readonly viewModel: ComposerTelemetryDialogModel;
  readonly model: ComposerTelemetryModel;
}

function toneBarClass(tone: "normal" | "warning" | "critical"): string {
  if (tone === "critical") return "bg-error";
  if (tone === "warning") return "bg-warning";
  return "bg-text-primary/75";
}

function ContextSourceCaption({
  caption,
  tooltip,
}: {
  readonly caption: string | null;
  readonly tooltip: string | null;
}) {
  if (caption === null) return null;
  if (tooltip !== null) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              tabIndex={0}
              className="inline-flex w-fit cursor-help text-2xs tabular-nums text-text-muted underline decoration-dotted underline-offset-3 focus-visible:outline-none"
            />
          }
        >
          {caption}
        </TooltipTrigger>
        <TooltipPopup side="top">
          <div className="max-w-64 text-2xs leading-relaxed">{tooltip}</div>
        </TooltipPopup>
      </Tooltip>
    );
  }
  return <p className="text-2xs tabular-nums text-text-muted">{caption}</p>;
}

function ContextWindowSection({
  context,
}: {
  readonly context: ComposerTelemetryDialogModel["context"];
}) {
  const gt = useGT();
  const sourceCaption = context.description.caption ?? context.description.windowLabel;

  return (
    <section data-slot="telemetry-context-window" className="space-y-2 py-4 first:pt-1">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
        <h3 className="font-medium text-text-primary">{gt("Context window")}</h3>
        <span className="tabular-nums text-text-secondary">
          {context.hasWindow && context.usedTokens !== null
            ? `${formatCompactTokenCount(context.usedTokens)} / ${formatCompactTokenCount(context.compactBudgetTokens)}`
            : context.hasUsedOnly && context.usedTokens !== null
              ? formatCompactTokenCount(context.usedTokens)
              : context.isCompactedPending
                ? context.compactBudgetTokens > 0
                  ? `${gt("Compacted")} / ${formatCompactTokenCount(context.compactBudgetTokens)}`
                  : gt("Compacted")
                : UNAVAILABLE_DASH}
        </span>
      </div>
      {context.hasWindow ? (
        <>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-track">
            {context.ratio > 0 ? (
              <div
                className={cn("h-full rounded-full", toneBarClass(context.tone))}
                style={{ width: `${Math.min(100, Math.max(0, context.ratio * 100)).toFixed(1)}%` }}
              />
            ) : null}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-2xs tabular-nums text-text-muted">
            <span>{gt("{percent}% used", { percent: context.percent })}</span>
            <span
              className={
                context.effectiveCompactAt !== null || context.hasReachedCompactBudget
                  ? toneTextClass(context.tone)
                  : undefined
              }
            >
              {gt("{label}: {count} ({percent}%)", {
                label: context.description.availableLabel,
                count: formatCompactTokenCount(context.availableTokens),
                percent: context.availablePercent,
              })}
            </span>
          </div>
          {context.description.overshootNotice !== null ? (
            <p className="text-2xs font-medium text-warning">
              {context.description.overshootNotice}
            </p>
          ) : null}
          <ContextSourceCaption caption={sourceCaption} tooltip={context.description.tooltip} />
        </>
      ) : context.isCompactedPending ? (
        <div className="space-y-1.5">
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-track" />
          <div className="flex flex-wrap items-center justify-between gap-2 text-2xs tabular-nums text-text-muted">
            <span>{gt("Context usage updates after the next reply.")}</span>
            {context.beforeTokenCount !== null ? (
              <span>
                {gt("Before {before}", {
                  before: formatCompactTokenCount(context.beforeTokenCount),
                })}
              </span>
            ) : null}
          </div>
          <ContextSourceCaption
            caption={context.description.pendingLimitCaption}
            tooltip={context.description.tooltip}
          />
        </div>
      ) : (
        <p className="text-xs text-text-muted">{gt("Context window size unavailable")}</p>
      )}
    </section>
  );
}

export function TelemetryTokenTab({ viewModel, model }: TelemetryTokenTabProps) {
  const gt = useGT();
  const locale = useLocale();
  const { context, tokenBreakdown, cost, usageLimits } = viewModel;

  const hasReportedCost =
    cost.reported != null && Number.isFinite(cost.reported.amount) && cost.reported.amount >= 0;
  const hasEstimatedCost =
    !hasReportedCost &&
    cost.estimatedCostUsd !== null &&
    Number.isFinite(cost.estimatedCostUsd) &&
    cost.estimatedCostUsd > 0;
  const primaryCost = hasReportedCost
    ? formatReportedCost(cost.reported!, locale)
    : hasEstimatedCost
      ? formatUsd(cost.estimatedCostUsd!, locale)
      : null;
  const costCaption = hasReportedCost ? gt("Reported") : hasEstimatedCost ? gt("Estimated") : null;
  const cacheSavingsLabel =
    cost.cacheSavingsUsd !== null && cost.cacheSavingsUsd > 0
      ? formatUsd(cost.cacheSavingsUsd, locale)
      : null;
  const hasCostOrQuota = primaryCost !== null || usageLimits.cards.length > 0;

  return (
    <div data-slot="telemetry-token-tab" className="divide-y divide-hairline">
      <ContextWindowSection context={context} />

      {tokenBreakdown.showSubagentSplit && tokenBreakdown.ownershipRows.length > 0 ? (
        <section data-slot="telemetry-ownership-split" className="space-y-2 py-4">
          <h3 className="text-xs font-medium text-text-primary">
            {gt("Main thread vs subagents")}
          </h3>
          <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-track">
            {tokenBreakdown.ownershipRows.map((row) =>
              row.percent > 0 ? (
                <div
                  key={row.id}
                  className={cn(
                    "h-full",
                    row.id === "main_thread" ? "bg-text-primary/75" : "bg-text-muted/45",
                  )}
                  style={{ width: `${row.percent.toFixed(1)}%` }}
                />
              ) : null,
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs tabular-nums text-text-muted">
            {tokenBreakdown.ownershipRows.map((row) => (
              <span key={row.id} className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-2 rounded-full",
                    row.id === "main_thread" ? "bg-text-primary/75" : "bg-text-muted/45",
                  )}
                />
                <span>{row.id === "main_thread" ? gt("Main thread") : gt("Subagents")}</span>
                <span className="font-medium text-text-primary">
                  {formatCompactTokenCount(row.tokens)}
                </span>
                <span>{`(${row.percentLabel})`}</span>
              </span>
            ))}
          </div>
        </section>
      ) : null}

      <section data-slot="telemetry-cost-quota" className="space-y-2.5 py-4">
        <h3 className="text-xs font-medium text-text-primary">{gt("Cost & quota")}</h3>
        {!hasCostOrQuota ? (
          <p className="text-xs text-text-muted">
            {gt("Provider did not report cost or quota data")}
          </p>
        ) : (
          <div className="space-y-3">
            {primaryCost !== null ? (
              <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs tabular-nums">
                <div className="flex items-baseline gap-2">
                  <span className="text-base font-medium text-text-primary">{primaryCost}</span>
                  {costCaption ? (
                    <span className="text-2xs text-text-muted">{costCaption}</span>
                  ) : null}
                </div>
                {cacheSavingsLabel ? (
                  <span className="text-2xs text-emerald-accent">
                    {gt("Saved {amount} from cache", { amount: cacheSavingsLabel })}
                  </span>
                ) : null}
              </div>
            ) : null}

            {usageLimits.cards.length > 0 ? (
              <ul className="divide-y divide-hairline">
                {usageLimits.cards.map((card) => (
                  <li key={card.key} className="space-y-1 py-2 first:pt-0 last:pb-0">
                    <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                      <span className="truncate text-text-secondary">
                        {card.showProviderLabel
                          ? `${card.providerLabel} · ${card.windowLabel}`
                          : card.windowLabel}
                      </span>
                      <span className="flex shrink-0 items-center gap-2">
                        {card.resetsLabel ? (
                          <span className="text-2xs text-text-muted">{card.resetsLabel}</span>
                        ) : null}
                        <span className={cn("font-medium", toneTextClass(card.tone))}>
                          {gt("{percent}% left", { percent: Math.round(card.remainingPercent) })}
                        </span>
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-track">
                      <div
                        className={cn("h-full rounded-full", toneBarClass(card.tone))}
                        style={{
                          width: `${Math.min(100, Math.max(0, card.remainingPercent)).toFixed(1)}%`,
                        }}
                      />
                    </div>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        )}
      </section>

      <section data-slot="telemetry-exact-totals" className="py-4">
        <dl className="grid grid-cols-3 gap-4 text-xs tabular-nums">
          <div className="space-y-0.5">
            <dt className="text-text-muted">{gt("Total input")}</dt>
            <dd className="text-sm font-medium text-text-primary">
              {model.totalInputTokens.toLocaleString()}
            </dd>
          </div>
          <div className="space-y-0.5">
            <dt className="text-text-muted">{gt("Cached input")}</dt>
            <dd className="text-sm font-medium text-text-primary">
              {model.totalCachedInputTokens.toLocaleString()}
            </dd>
          </div>
          <div className="space-y-0.5">
            <dt className="text-text-muted">{gt("Total output")}</dt>
            <dd className="text-sm font-medium text-text-primary">
              {model.totalOutputTokens.toLocaleString()}
            </dd>
          </div>
        </dl>
      </section>
    </div>
  );
}
