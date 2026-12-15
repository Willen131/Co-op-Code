import type { ThreadTokenUsageSnapshot } from "@coop-code/contracts";
import { formatDuration } from "@coop-code/shared/orchestrationTimingCopy";
import { formatUsd } from "@coop-code/shared/usageFormat";
import type { useGT, useMessages } from "gt-react";

import { formatRelativeTimeLabel } from "../../../timestampFormat";
import type { ContextUsageTone } from "../ContextUsageMiniPill";
import type {
  TelemetryAnomalyKind,
  TelemetryHeaderModel,
  TelemetryJumpTarget,
} from "../composerTelemetryDialog.logic";

export const UNAVAILABLE_DASH = "\u2013";

export function formatReportedCost(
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

export function formatEpochRelative(
  atMs: number | null,
  now: number,
  messages: ReturnType<typeof useMessages>,
): string | null {
  if (atMs === null || !Number.isFinite(atMs)) return null;
  const label = formatRelativeTimeLabel(new Date(atMs).toISOString(), now, messages);
  return label.length > 0 ? label : null;
}

export function formatCompactDuration(
  ms: number | null,
  messages: ReturnType<typeof useMessages>,
): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return UNAVAILABLE_DASH;
  return formatDuration(ms, messages);
}

export function toneTextClass(tone: ContextUsageTone): string {
  if (tone === "critical") return "text-error";
  if (tone === "warning") return "text-warning";
  return "text-text-primary";
}

export function statusToneClass(status: string): string {
  if (status === "failed" || status === "error") return "text-error";
  if (status === "running" || status === "waiting" || status === "pending") return "text-warning";
  if (status === "completed") return "text-emerald-accent";
  return "text-text-muted";
}

export function formatAnomalyKindLabel(
  kind: TelemetryAnomalyKind,
  gt: ReturnType<typeof useGT>,
): string {
  switch (kind) {
    case "tool_failure":
      return gt("Tool failure");
    case "retry":
      return gt("Retry");
    case "interrupted":
      return gt("Interrupted");
    case "failed":
      return gt("Failed");
    case "error":
      return gt("Error");
  }
}

export function formatScopeDescription(
  header: TelemetryHeaderModel,
  gt: ReturnType<typeof useGT>,
): string {
  switch (header.scopeKind) {
    case "loaded_window":
      return gt("Loaded history ({loaded} of {total} turns)", {
        loaded: header.loadedTurnCount,
        total: header.totalTurnCount,
      });
    case "fork_branch":
      return gt("Current fork branch only");
    case "fork_loaded_window":
      return gt("Current fork branch ({loaded} of {total} turns loaded)", {
        loaded: header.loadedTurnCount,
        total: header.totalTurnCount,
      });
    case "full_thread":
      return gt("Full session history");
  }
}

export function isJumpTargetActionable(target: TelemetryJumpTarget | null): boolean {
  return target !== null && !target.unloaded;
}
