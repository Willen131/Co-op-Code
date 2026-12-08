import type { MountedMcpProfile } from "@coop-code/contracts";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@coop-code/provider-core/server/runtimeInstructions";

import {
  COOP_CODE_BROWSER_TOOL_INSTRUCTIONS,
  COOP_CODE_DEVICE_TOOL_INSTRUCTIONS,
  coopOrchestrationSectionsForProfile,
  shouldIncludeBrowserInstructionsForProfile,
  shouldIncludeDeviceInstructionsForProfile,
} from "@coop-code/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface CoopCodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
}

const normalizeAvailability = (
  availability: boolean | CoopCodeToolAvailability,
): CoopCodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (
  availability: boolean | CoopCodeToolAvailability,
  mountedProfile?: MountedMcpProfile,
): string => {
  const tools = normalizeAvailability(availability);
  return [
    shouldIncludeBrowserInstructionsForProfile(tools.browser, mountedProfile)
      ? COOP_CODE_BROWSER_TOOL_INSTRUCTIONS
      : "",
    shouldIncludeDeviceInstructionsForProfile(tools.device, mountedProfile)
      ? COOP_CODE_DEVICE_TOOL_INSTRUCTIONS
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
};

export interface CodexRuntimeInfo {
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | CoopCodeToolAvailability = true,
  mountedProfile?: MountedMcpProfile,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const tools = toolInstructions(toolsAvailable, mountedProfile);
  const sections = coopOrchestrationSectionsForProfile(mountedProfile);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      sections.map((section, index) => [
        `coop_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    coop_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    ...(tools ? { coop_code_tools: { kind: "application", value: tools } } : {}),
  };
}
