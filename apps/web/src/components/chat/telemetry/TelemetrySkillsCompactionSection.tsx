import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { formatCompactTokenCount } from "../composerTelemetry.logic";
import type { ComposerTelemetryDialogModel } from "../composerTelemetryDialog.logic";
import { formatEpochRelative, UNAVAILABLE_DASH } from "./telemetryFormat";

interface TelemetrySkillsCompactionSectionProps {
  readonly viewModel: ComposerTelemetryDialogModel;
  readonly now: number;
}

const SKILL_PREVIEW_LIMIT = 6;

export function TelemetrySkillsCompactionSection({
  viewModel,
  now,
}: TelemetrySkillsCompactionSectionProps) {
  const gt = useGT();
  const messages = useMessages();
  const [showAllSkills, setShowAllSkills] = useState(false);
  const [expandedSummaryId, setExpandedSummaryId] = useState<string | null>(null);

  const { skillRows, compaction, compactionHistory } = viewModel;
  const visibleSkills = showAllSkills ? skillRows : skillRows.slice(0, SKILL_PREVIEW_LIMIT);
  const hiddenSkillCount = Math.max(0, skillRows.length - visibleSkills.length);
  const hasCompactions = compaction.totalCount > 0 || compaction.latest !== null;

  return (
    <>
      {skillRows.length > 0 ? (
        <section data-slot="telemetry-skills" className="space-y-2 py-4">
          <h3 className="text-xs font-medium text-text-primary">{gt("Skills")}</h3>
          <div className="flex flex-wrap items-center gap-1.5">
            {visibleSkills.map(({ skill, count }) => {
              const title = skill.displayName ?? skill.name;
              return (
                <Tooltip key={`${skill.scope}:${skill.name}:${skill.path}`}>
                  <TooltipTrigger
                    render={
                      <span
                        tabIndex={0}
                        className="inline-flex items-center gap-1 rounded-md border border-hairline bg-subcard px-2 py-0.5 text-2xs text-text-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
                      />
                    }
                  >
                    <span className="max-w-44 truncate text-text-primary">{title}</span>
                    {count > 0 ? (
                      <span className="font-medium tabular-nums text-text-muted">{`×${count}`}</span>
                    ) : null}
                  </TooltipTrigger>
                  <TooltipPopup side="top">
                    <div className="max-w-72 space-y-0.5 text-2xs">
                      <p className="font-medium">{title}</p>
                      {skill.shortDescription || skill.description ? (
                        <p className="text-text-muted">
                          {skill.shortDescription ?? skill.description}
                        </p>
                      ) : null}
                      {skill.path ? (
                        <p className="break-all font-mono text-text-faint">{skill.path}</p>
                      ) : null}
                    </div>
                  </TooltipPopup>
                </Tooltip>
              );
            })}
            {hiddenSkillCount > 0 ? (
              <button
                type="button"
                onClick={() => setShowAllSkills(true)}
                className="cursor-pointer rounded-md border border-hairline px-2 py-0.5 text-2xs font-medium tabular-nums text-text-muted transition-colors hover:bg-track hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
              >
                {`+${hiddenSkillCount}`}
              </button>
            ) : null}
          </div>
        </section>
      ) : null}

      <section data-slot="telemetry-compaction" className="space-y-2 py-4">
        <div className="flex items-center justify-between gap-2 text-xs">
          <h3 className="font-medium text-text-primary">{gt("Compactions")}</h3>
          <span className="tabular-nums text-text-muted">{compaction.totalCount}</span>
        </div>

        {!hasCompactions ? (
          <p className="text-xs text-text-muted">{gt("No context compactions yet")}</p>
        ) : (
          <div className="space-y-2">
            {compaction.unloadedEarlierCount > 0 ? (
              <p className="text-2xs tabular-nums text-text-muted">
                {gt(
                  "{count, plural, one {{count} earlier compaction is outside loaded history.} other {{count} earlier compactions are outside loaded history.}}",
                  { count: compaction.unloadedEarlierCount },
                )}
              </p>
            ) : null}

            {compactionHistory.length === 0 && compaction.latest !== null ? (
              <div className="flex flex-wrap items-center justify-between gap-2 py-1 text-xs tabular-nums">
                <div className="flex items-center gap-2 text-text-secondary">
                  <span>{gt("Latest compaction")}</span>
                  {compaction.latest.trigger ? (
                    <span className="text-2xs text-text-muted">
                      {compaction.latest.trigger === "manual" ? gt("Manual") : gt("Auto")}
                    </span>
                  ) : null}
                  {compaction.latest.turnOrdinal !== null ? (
                    <span className="text-2xs text-text-muted">
                      {gt("Turn {turn}", { turn: compaction.latest.turnOrdinal })}
                    </span>
                  ) : null}
                </div>
                <div className="flex items-center gap-2 text-text-primary">
                  <span>
                    {compaction.latest.beforeTokenCount !== null &&
                    compaction.latest.afterTokenCount !== null
                      ? `${formatCompactTokenCount(compaction.latest.beforeTokenCount)} → ${formatCompactTokenCount(compaction.latest.afterTokenCount)}`
                      : UNAVAILABLE_DASH}
                  </span>
                  {compaction.latest.savedPercentLabel ? (
                    <span className="text-emerald-accent">
                      {`-${compaction.latest.savedPercentLabel}`}
                    </span>
                  ) : null}
                </div>
              </div>
            ) : null}

            {compactionHistory.length > 0 ? (
              <ul className="divide-y divide-hairline">
                {compactionHistory.map((row) => {
                  const rel = formatEpochRelative(row.completedAtMs, now, messages);
                  const summaryOpen = expandedSummaryId === row.id;
                  const triggerLabel =
                    row.trigger === "manual"
                      ? gt("Manual")
                      : row.trigger === "auto"
                        ? gt("Auto")
                        : null;
                  const rangeLabel =
                    row.beforeTokenCount !== null && row.afterTokenCount !== null
                      ? `${formatCompactTokenCount(row.beforeTokenCount)} → ${formatCompactTokenCount(row.afterTokenCount)}`
                      : UNAVAILABLE_DASH;
                  return (
                    <li key={row.id} className="space-y-1 py-2 text-xs tabular-nums">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 text-text-secondary">
                          {row.turnOrdinal !== null ? (
                            <span className="font-medium text-text-primary">
                              {gt("Turn {turn}", { turn: row.turnOrdinal })}
                            </span>
                          ) : null}
                          {triggerLabel ? (
                            <span className="text-2xs text-text-muted">{triggerLabel}</span>
                          ) : null}
                          {rel ? <span className="text-2xs text-text-faint">{rel}</span> : null}
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="text-text-primary">{rangeLabel}</span>
                          {row.savedPercentLabel ? (
                            <span className="text-emerald-accent">
                              {`-${row.savedPercentLabel}`}
                            </span>
                          ) : null}
                          {row.summary ? (
                            <button
                              type="button"
                              aria-expanded={summaryOpen}
                              aria-label={gt("Toggle compaction summary")}
                              onClick={() =>
                                setExpandedSummaryId((prev) => (prev === row.id ? null : row.id))
                              }
                              className="cursor-pointer rounded-sm p-0.5 text-text-muted hover:bg-track hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
                            >
                              {summaryOpen ? (
                                <ChevronDownIcon className="size-3.5" aria-hidden="true" />
                              ) : (
                                <ChevronRightIcon className="size-3.5" aria-hidden="true" />
                              )}
                            </button>
                          ) : null}
                        </div>
                      </div>
                      {row.summary && summaryOpen ? (
                        <p className="text-2xs leading-relaxed text-text-muted">{row.summary}</p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </div>
        )}
      </section>
    </>
  );
}
