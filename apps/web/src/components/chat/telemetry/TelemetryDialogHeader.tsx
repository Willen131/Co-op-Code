import { useGT, useMessages } from "gt-react";
import { InfoIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { DialogHeader, DialogTitle } from "../../ui/dialog";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import type {
  TelemetryActiveActionKind,
  TelemetryHeaderModel,
  TelemetryHeaderStatusKind,
} from "../composerTelemetryDialog.logic";
import { formatCompactDuration, formatScopeDescription, UNAVAILABLE_DASH } from "./telemetryFormat";

interface TelemetryDialogHeaderProps {
  readonly header: TelemetryHeaderModel;
  readonly activeModelLabel?: string | null | undefined;
}

function statusPillMeta(
  status: TelemetryHeaderStatusKind,
  gt: ReturnType<typeof useGT>,
): { readonly label: string; readonly dotClass: string; readonly textClass: string } {
  switch (status) {
    case "running":
      return {
        label: gt("Running"),
        dotClass: "bg-emerald-accent",
        textClass: "text-emerald-accent",
      };
    case "awaiting_approval":
      return {
        label: gt("Awaiting approval"),
        dotClass: "bg-warning",
        textClass: "text-warning",
      };
    case "error":
      return {
        label: gt("Error"),
        dotClass: "bg-error",
        textClass: "text-error",
      };
    case "idle":
      return {
        label: gt("Idle"),
        dotClass: "bg-text-faint",
        textClass: "text-text-muted",
      };
  }
}

function activeActionLabel(
  kind: TelemetryActiveActionKind,
  detail: string | null,
  gt: ReturnType<typeof useGT>,
): string | null {
  if (kind === null) return null;
  if (detail && detail.trim().length > 0) return detail.trim();
  switch (kind) {
    case "tool":
      return gt("Calling tool");
    case "subagent":
      return gt("Running subagent");
    case "approval":
      return gt("Waiting for approval");
    case "compacting":
      return gt("Compacting context");
    case "thinking":
      return gt("Thinking");
  }
}

export function TelemetryDialogHeader({ header, activeModelLabel }: TelemetryDialogHeaderProps) {
  const gt = useGT();
  const messages = useMessages();
  const pill = statusPillMeta(header.status, gt);
  const showActiveDetail = header.status === "running" || header.status === "awaiting_approval";
  const actionText = showActiveDetail
    ? activeActionLabel(header.activeActionKind, header.activeActionDetail, gt)
    : null;
  const elapsedText =
    showActiveDetail && header.activeStepElapsedMs !== null && header.activeStepElapsedMs > 0
      ? formatCompactDuration(header.activeStepElapsedMs, messages)
      : null;
  const scopeText = formatScopeDescription(header, gt);

  return (
    <DialogHeader>
      <div className="flex flex-wrap items-center gap-2 pe-8">
        <DialogTitle>{gt("Session telemetry")}</DialogTitle>
        <span
          data-slot="telemetry-status-pill"
          className="inline-flex items-center gap-1.5 rounded-full bg-subcard px-2.5 py-0.5 text-xs font-medium tabular-nums border border-hairline"
        >
          <span
            aria-hidden="true"
            className={cn("size-1.5 shrink-0 rounded-full", pill.dotClass)}
          />
          <span className={pill.textClass}>{pill.label}</span>
          {actionText !== null || elapsedText !== null ? (
            <span className="text-text-muted font-normal">
              {actionText !== null && elapsedText !== null && elapsedText !== UNAVAILABLE_DASH
                ? `${actionText} · ${elapsedText}`
                : (actionText ?? elapsedText)}
            </span>
          ) : null}
        </span>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={gt("Telemetry scope")}
                className="inline-flex size-6 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-track hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
              />
            }
          >
            <InfoIcon className="size-3.5" aria-hidden="true" />
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            <div className="flex flex-col gap-0.5 text-2xs">
              <span>{scopeText}</span>
              {activeModelLabel ? (
                <span className="text-text-muted">{activeModelLabel}</span>
              ) : null}
            </div>
          </TooltipPopup>
        </Tooltip>
      </div>
    </DialogHeader>
  );
}
