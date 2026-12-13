import { useGT, useMessages } from "gt-react";
import { BotIcon, FilePenLineIcon, FileSearchIcon, TerminalIcon } from "lucide-react";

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
  type TokenBreakdownRow,
} from "./composerTelemetryDialog.logic";

export interface ComposerTelemetryDialogProps extends Omit<
  ComposerTelemetryDialogLogicInput,
  "resolveMessage"
> {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly activeModelLabel?: string | null | undefined;
}

function toneTextClass(tone: ContextUsageTone): string {
  if (tone === "critical") return "text-error";
  if (tone === "warning") return "text-warning";
  return "text-emerald-accent";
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

function ToolDistributionCard({
  buckets,
}: {
  readonly buckets: ComposerTelemetryDialogModel["toolDistribution"];
}) {
  const gt = useGT();

  const metaForBucket = (id: ComposerTelemetryDialogModel["toolDistribution"][number]["id"]) => {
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
      <div className="flex flex-col gap-2">
        {buckets.map((bucket) => {
          const { label, Icon } = metaForBucket(bucket.id);
          const hasLineDelta = bucket.additions > 0 || bucket.deletions > 0;
          const detailLabel = hasLineDelta
            ? `+${bucket.additions} / -${bucket.deletions}`
            : bucket.estimatedTokens > 0
              ? `~${formatCompactTokenCount(bucket.estimatedTokens)} tok`
              : null;
          return (
            <div key={bucket.id} className="flex items-center justify-between gap-2 text-xs">
              <span className="flex min-w-0 items-center gap-1.5 text-text-muted">
                <Icon className="size-3.5 shrink-0 opacity-75" aria-hidden="true" />
                <span className="truncate">{label}</span>
              </span>
              <span className="shrink-0 text-right">
                <span className="font-medium text-text-primary">
                  {gt("{count, plural, one {{count} call} other {{count} calls}}", {
                    count: bucket.count,
                  })}
                </span>
                {detailLabel ? (
                  <span className="ms-1.5 text-2xs text-text-muted">{detailLabel}</span>
                ) : null}
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function SkillsCompactionCard({
  compactionCount,
  skillsAndCompaction,
  untilAutoCompactTokens,
}: {
  readonly compactionCount: number;
  readonly skillsAndCompaction: ComposerTelemetryDialogModel["skillsAndCompaction"];
  readonly untilAutoCompactTokens: number | null;
}) {
  const gt = useGT();
  const { enabledSkillNames, triggeredSkillNames, latestCompaction } = skillsAndCompaction;
  const shownSkills = (
    triggeredSkillNames.length > 0 ? triggeredSkillNames : enabledSkillNames
  ).slice(0, 5);
  const totalSkillPool =
    triggeredSkillNames.length > 0 ? triggeredSkillNames.length : enabledSkillNames.length;
  const extraSkillCount = Math.max(0, totalSkillPool - shownSkills.length);

  return (
    <section className="flex flex-col gap-2.5 rounded-xl border border-border/70 bg-muted/25 p-3.5 tabular-nums">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-text-primary">{gt("Skills & compaction")}</h3>
        {compactionCount > 0 ? (
          <span className="rounded-md bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning">
            {gt("Compacted {count}x", { count: compactionCount })}
          </span>
        ) : (
          <span className="rounded-md bg-track px-1.5 py-0.5 text-2xs text-text-muted">
            {gt("Not compacted")}
          </span>
        )}
      </div>

      <div className="flex flex-col gap-1">
        <span className="text-2xs text-text-muted">
          {triggeredSkillNames.length > 0 ? gt("Triggered skills") : gt("Available skills")}
        </span>
        {shownSkills.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {shownSkills.map((name) => (
              <span
                key={name}
                className="rounded-md border border-border/60 bg-background/60 px-1.5 py-0.5 text-2xs text-text-primary"
              >
                {name}
              </span>
            ))}
            {extraSkillCount > 0 ? (
              <span className="px-1 py-0.5 text-2xs text-text-muted">
                {gt("+{count} more", { count: extraSkillCount })}
              </span>
            ) : null}
          </div>
        ) : (
          <span className="text-xs text-text-muted">{gt("No skills configured")}</span>
        )}
      </div>

      <div className="flex flex-col gap-1 border-t border-border/60 pt-2 text-xs">
        {latestCompaction !== null &&
        latestCompaction.beforeTokenCount !== null &&
        latestCompaction.afterTokenCount !== null ? (
          <div className="flex items-center justify-between gap-2">
            <span className="text-text-muted">{gt("Last compaction")}</span>
            <span className="font-medium text-text-primary">
              {`${formatCompactTokenCount(latestCompaction.beforeTokenCount)} → ${formatCompactTokenCount(latestCompaction.afterTokenCount)}`}
              {latestCompaction.savedPercentLabel ? (
                <span className="ms-1 text-2xs text-emerald-accent">
                  {`(-${latestCompaction.savedPercentLabel})`}
                </span>
              ) : null}
            </span>
          </div>
        ) : latestCompaction !== null &&
          latestCompaction.beforeTokenCount !== null &&
          latestCompaction.afterTokenCount === null ? (
          <div className="flex items-center justify-between gap-2">
            <span className="text-text-muted">{gt("Last compaction")}</span>
            <span className="font-medium text-text-primary">
              {gt("Before {before} · pending", {
                before: formatCompactTokenCount(latestCompaction.beforeTokenCount),
              })}
            </span>
          </div>
        ) : null}
        {untilAutoCompactTokens !== null ? (
          <span className="text-2xs text-text-muted">
            {gt("{count} tokens until auto-compaction", {
              count: formatCompactTokenCount(untilAutoCompactTokens),
            })}
          </span>
        ) : latestCompaction !== null && latestCompaction.afterTokenCount === null ? (
          <span className="text-2xs text-text-muted">
            {gt("Context usage updates after the next reply.")}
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

function TokenCompositionSection({
  dialogModel,
  totalTokensLabel,
  subagentCount,
}: {
  readonly dialogModel: ComposerTelemetryDialogModel;
  readonly totalTokensLabel: string | null;
  readonly subagentCount: number;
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
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-text-primary">
          {gt("Context & cumulative token usage")}
        </h3>
        {totalTokensLabel ? (
          <span className="text-xs font-medium text-text-primary">{`${totalTokensLabel} tok`}</span>
        ) : null}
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

export function ComposerTelemetryDialog({
  open,
  onOpenChange,
  activeModelLabel,
  ...logicInput
}: ComposerTelemetryDialogProps) {
  const gt = useGT();
  const messages = useMessages();
  const { model, isSubagentThread } = logicInput;
  const dialogModel = deriveComposerTelemetryDialogModel({
    ...logicInput,
    resolveMessage: messages,
  });

  const turnStepsLabel = model.showTurnSteps
    ? gt(
        "{turnCount, plural, one {{turnCount} turn} other {{turnCount} turns}} {stepCount, plural, one {{stepCount} step} other {{stepCount} steps}}",
        { turnCount: model.turnCount, stepCount: model.stepCount },
      )
    : "–";

  const { context } = dialogModel;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{gt("Session telemetry")}</DialogTitle>
          <DialogDescription>
            {gt("Live token accounting, context budget, provider quotas, and tool activity.")}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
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
                  <span className="text-2xs text-text-muted">
                    {gt("Context usage updates after the next reply.")}
                  </span>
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
                  {gt("{count} cached", {
                    count: formatCompactTokenCount(model.totalCachedInputTokens),
                  })}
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

          <TokenCompositionSection
            dialogModel={dialogModel}
            totalTokensLabel={model.totalTokensLabel}
            subagentCount={model.subagentCount}
          />

          <UsageLimitsSection
            usageLimits={dialogModel.usageLimits}
            activeModelLabel={activeModelLabel}
          />

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <ToolDistributionCard buckets={dialogModel.toolDistribution} />
            <SkillsCompactionCard
              compactionCount={model.compactionCount}
              skillsAndCompaction={dialogModel.skillsAndCompaction}
              untilAutoCompactTokens={context.untilAutoCompactTokens}
            />
          </div>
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
