import type { EnvironmentId, ThreadId } from "@coop-code/contracts";
import { useGT, useMessages } from "gt-react";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  CircleDotIcon,
  ClockIcon,
  XCircleIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { formatCompactTokenCount } from "../composerTelemetry.logic";
import type {
  ComposerTelemetryDialogModel,
  TelemetrySubagentRow,
} from "../composerTelemetryDialog.logic";
import { formatCompactDuration, statusToneClass, UNAVAILABLE_DASH } from "./telemetryFormat";

interface TelemetrySubagentsTabProps {
  readonly viewModel: ComposerTelemetryDialogModel;
  readonly onSelectThread?:
    | ((threadId: ThreadId, environmentId?: EnvironmentId) => void)
    | undefined;
}

function SubagentStatusCell({ status }: { readonly status: string }) {
  const gt = useGT();
  const label =
    status === "running"
      ? gt("Running")
      : status === "waiting"
        ? gt("Waiting")
        : status === "pending"
          ? gt("Pending")
          : status === "completed"
            ? gt("Completed")
            : status === "failed" || status === "error"
              ? gt("Failed")
              : status === "cancelled"
                ? gt("Cancelled")
                : status === "interrupted"
                  ? gt("Interrupted")
                  : gt("Idle");

  const Icon =
    status === "completed"
      ? CheckCircle2Icon
      : status === "failed" || status === "error"
        ? AlertCircleIcon
        : status === "cancelled" || status === "interrupted"
          ? XCircleIcon
          : status === "running" || status === "waiting" || status === "pending"
            ? CircleDotIcon
            : ClockIcon;

  return (
    <span
      className={cn("inline-flex items-center gap-1 whitespace-nowrap", statusToneClass(status))}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

function resolveSubagentTarget(row: TelemetrySubagentRow): {
  readonly threadId: ThreadId;
  readonly environmentId?: EnvironmentId;
} | null {
  if (row.subagent.remoteChild) {
    return {
      threadId: row.subagent.remoteChild.threadId,
      environmentId: row.subagent.remoteChild.environmentId,
    };
  }
  if (row.subagent.childThreadId) {
    return { threadId: row.subagent.childThreadId };
  }
  return null;
}

export function TelemetrySubagentsTab({ viewModel, onSelectThread }: TelemetrySubagentsTabProps) {
  const gt = useGT();
  const messages = useMessages();
  const { subagentRows, subagentsSummary } = viewModel;

  if (subagentsSummary.totalCount === 0 && subagentRows.length === 0) {
    return <p className="py-6 text-xs text-text-muted">{gt("No subagents in this session")}</p>;
  }

  return (
    <div data-slot="telemetry-subagents-tab" className="space-y-3 py-1">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums">
        <p className="text-text-secondary">
          {gt(
            "{total, plural, one {{total} subagent} other {{total} subagents}} ({running} running · {failed} failed · {completed} completed)",
            {
              total: subagentsSummary.totalCount,
              running: subagentsSummary.runningCount,
              failed: subagentsSummary.failedCount,
              completed: subagentsSummary.completedCount,
            },
          )}
        </p>
        {subagentsSummary.loadedCount < subagentsSummary.totalCount ? (
          <span className="text-2xs text-text-muted">
            {gt("Showing {loaded} loaded", { loaded: subagentsSummary.loadedCount })}
          </span>
        ) : null}
      </div>

      <div className="overflow-x-auto border-t border-hairline">
        <table className="w-full border-collapse text-left text-xs tabular-nums">
          <thead>
            <tr className="border-b border-hairline text-2xs font-medium text-text-muted">
              <th className="py-2 pe-3 font-medium">{gt("Name")}</th>
              <th className="py-2 pe-3 font-medium">{gt("Model")}</th>
              <th className="py-2 pe-3 text-right font-medium">{gt("Duration")}</th>
              <th className="py-2 pe-3 text-right font-medium">{gt("Tokens")}</th>
              <th className="py-2 text-right font-medium">{gt("Status")}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-hairline">
            {subagentRows.map((row) => {
              const target = resolveSubagentTarget(row);
              const clickable = target !== null && onSelectThread !== undefined;
              const openRow = () => {
                if (target && onSelectThread) {
                  onSelectThread(target.threadId, target.environmentId);
                }
              };
              return (
                <tr
                  key={row.subagent.id}
                  onClick={clickable ? openRow : undefined}
                  className={cn(
                    "h-9 transition-colors",
                    clickable && "cursor-pointer hover:bg-track/40",
                  )}
                >
                  <td className="max-w-56 py-1.5 pe-3">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          clickable ? (
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                openRow();
                              }}
                              className="block max-w-full cursor-pointer truncate text-left font-medium text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
                            />
                          ) : (
                            <span className="block max-w-full truncate font-medium text-text-primary" />
                          )
                        }
                      >
                        {row.displayTitle || row.fullTitle || UNAVAILABLE_DASH}
                      </TooltipTrigger>
                      <TooltipPopup side="top">
                        <span className="text-2xs">{row.fullTitle || row.displayTitle}</span>
                      </TooltipPopup>
                    </Tooltip>
                  </td>
                  <td className="max-w-32 truncate py-1.5 pe-3 text-text-muted">
                    {row.modelLabel ?? UNAVAILABLE_DASH}
                  </td>
                  <td className="whitespace-nowrap py-1.5 pe-3 text-right text-text-secondary">
                    {formatCompactDuration(row.durationMs, messages)}
                  </td>
                  <td className="whitespace-nowrap py-1.5 pe-3 text-right text-text-secondary">
                    {row.totalTokens !== null
                      ? formatCompactTokenCount(row.totalTokens)
                      : UNAVAILABLE_DASH}
                  </td>
                  <td className="py-1.5 text-right">
                    <SubagentStatusCell status={row.subagent.status} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
