import { useGT, useMessages } from "gt-react";
import { AlertTriangleIcon, ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import type {
  ComposerTelemetryDialogModel,
  TelemetryJumpTarget,
} from "../composerTelemetryDialog.logic";
import {
  formatAnomalyKindLabel,
  formatEpochRelative,
  isJumpTargetActionable,
} from "./telemetryFormat";

interface TelemetryAnomalyBannerProps {
  readonly anomalies: ComposerTelemetryDialogModel["anomalies"];
  readonly now: number;
  readonly onJumpToTarget?: ((target: TelemetryJumpTarget) => void) | undefined;
}

export function TelemetryAnomalyBanner({
  anomalies,
  now,
  onJumpToTarget,
}: TelemetryAnomalyBannerProps) {
  const gt = useGT();
  const messages = useMessages();
  const [expanded, setExpanded] = useState(false);

  if (anomalies.totalCount <= 0) return null;

  const hasCritical =
    anomalies.counts.error > 0 || anomalies.counts.failed > 0 || anomalies.counts.tool_failure > 0;
  const dominantSummary =
    anomalies.dominantKind !== null && anomalies.dominantCount > 0
      ? gt("{kind} ×{count}", {
          kind: formatAnomalyKindLabel(anomalies.dominantKind, gt),
          count: anomalies.dominantCount,
        })
      : null;
  const latestTurnText =
    anomalies.latestTurnOrdinal !== null
      ? gt("Latest at turn {turn}", { turn: anomalies.latestTurnOrdinal })
      : null;

  return (
    <section data-slot="telemetry-anomaly-banner" className="border-b border-hairline">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full cursor-pointer items-center justify-between gap-2 px-6 py-2 text-left text-xs transition-colors hover:bg-track/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
      >
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
          <AlertTriangleIcon
            aria-hidden="true"
            className={cn("size-3.5 shrink-0", hasCritical ? "text-error" : "text-warning")}
          />
          <span className={cn("font-medium", hasCritical ? "text-error" : "text-warning")}>
            {gt("{count, plural, one {{count} anomaly} other {{count} anomalies}}", {
              count: anomalies.totalCount,
            })}
          </span>
          {dominantSummary ? (
            <>
              <span aria-hidden="true" className="text-text-faint">
                ·
              </span>
              <span className="text-text-secondary">{dominantSummary}</span>
            </>
          ) : null}
          {latestTurnText ? (
            <>
              <span aria-hidden="true" className="text-text-faint">
                ·
              </span>
              <span className="text-text-muted">{latestTurnText}</span>
            </>
          ) : null}
        </span>
        {expanded ? (
          <ChevronDownIcon className="size-3.5 shrink-0 text-text-muted" aria-hidden="true" />
        ) : (
          <ChevronRightIcon className="size-3.5 shrink-0 text-text-muted" aria-hidden="true" />
        )}
      </button>
      {expanded ? (
        <ul className="max-h-44 divide-y divide-hairline overflow-y-auto border-t border-hairline px-6 py-1">
          {anomalies.items.map((item) => {
            const canJump = onJumpToTarget !== undefined && isJumpTargetActionable(item.jumpTarget);
            const unloaded = item.jumpTarget?.unloaded === true;
            const rel = formatEpochRelative(item.atMs, now, messages);
            const locParts: string[] = [];
            if (item.turnOrdinal !== null) {
              locParts.push(gt("Turn {turn}", { turn: item.turnOrdinal }));
            }
            if (item.stepOrdinal !== null) {
              locParts.push(`#${item.stepOrdinal}`);
            }
            return (
              <li key={item.id} className="flex items-start justify-between gap-3 py-2 text-xs">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
                    <span
                      className={cn(
                        "font-medium",
                        item.kind === "retry" || item.kind === "interrupted"
                          ? "text-warning"
                          : "text-error",
                      )}
                    >
                      {formatAnomalyKindLabel(item.kind, gt)}
                    </span>
                    {locParts.length > 0 ? (
                      <span className="text-text-muted">{locParts.join(" · ")}</span>
                    ) : null}
                    {item.title ? (
                      <span className="truncate font-medium text-text-primary">{item.title}</span>
                    ) : null}
                    {rel ? <span className="text-text-faint">{rel}</span> : null}
                  </div>
                  {item.message ? (
                    <p className="line-clamp-2 text-2xs text-text-muted">{item.message}</p>
                  ) : null}
                </div>
                {canJump && item.jumpTarget !== null ? (
                  <button
                    type="button"
                    onClick={() => onJumpToTarget(item.jumpTarget!)}
                    className="shrink-0 cursor-pointer rounded-md px-2 py-1 text-2xs font-medium text-text-secondary transition-colors hover:bg-track hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
                  >
                    {gt("Jump")}
                  </button>
                ) : (
                  <Tooltip>
                    <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
                      <button
                        type="button"
                        disabled
                        className="cursor-not-allowed rounded-md px-2 py-1 text-2xs font-medium text-text-faint"
                      >
                        {gt("Jump")}
                      </button>
                    </TooltipTrigger>
                    <TooltipPopup side="left">
                      <span className="text-2xs">
                        {unloaded
                          ? gt("Located in earlier unloaded history")
                          : gt("Timeline target unavailable")}
                      </span>
                    </TooltipPopup>
                  </Tooltip>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
