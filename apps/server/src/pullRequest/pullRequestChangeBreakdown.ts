import type { PullRequestChangeBreakdown } from "@coop-code/contracts";
import { summarizeChangedFiles } from "@coop-code/shared/changedFileKind";
import type { ProviderFileStats } from "@coop-code/source-control-core/server/PullRequestProvider";

export function toChangeBreakdown(stats: ProviderFileStats): PullRequestChangeBreakdown {
  if (stats.truncated) return null;
  return summarizeChangedFiles(stats.files);
}
