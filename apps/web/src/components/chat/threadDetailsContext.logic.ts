import type {
  ThreadStructure,
  ThreadStructureVisibleTurnItem,
} from "@coop-code/client-runtime/state/shell";
import {
  parseMaxContextTokensThreadTag,
  parsePresetThreadTag,
  type AgentPreset,
  type ToolActivitySource,
} from "@coop-code/contracts";

interface ThreadContextBudgetInput {
  readonly usedTokens: number | null | undefined;
  readonly modelMaxTokens: number;
  readonly presetMaxContextTokens?: number | null | undefined;
  readonly autoCompactThreshold?: number | null | undefined;
}

interface ThreadContextBudget {
  readonly effectiveMaxTokens: number;
  readonly modelMaxTokens: number;
  readonly presetCap: number | null;
  readonly usesPresetCap: boolean;
  readonly effectiveCompactAt: number | null;
  readonly usedPercent: number;
  readonly space: ReturnType<typeof contextSpace>;
}

export function resolveThreadPresetMaxContextTokens(
  threadTags?: ReadonlyArray<string>,
  agentPresets?: ReadonlyArray<AgentPreset>,
): number | null {
  const fromTag = parseMaxContextTokensThreadTag(threadTags);
  if (fromTag !== undefined) return fromTag;
  const presetId = parsePresetThreadTag(threadTags);
  if (presetId === undefined || !agentPresets) return null;
  const preset = agentPresets.find((entry) => entry.id === presetId);
  const presetMax = preset?.maxContextTokens;
  return typeof presetMax === "number" && Number.isInteger(presetMax) && presetMax > 0
    ? presetMax
    : null;
}

export function resolveThreadContextBudget(input: ThreadContextBudgetInput): ThreadContextBudget {
  const { usedTokens, modelMaxTokens, presetMaxContextTokens, autoCompactThreshold } = input;
  const usesPresetCap =
    presetMaxContextTokens != null &&
    presetMaxContextTokens > 0 &&
    (modelMaxTokens <= 0 || presetMaxContextTokens < modelMaxTokens);
  const effectiveMaxTokens = usesPresetCap ? presetMaxContextTokens : modelMaxTokens;
  const effectiveCompactAt =
    autoCompactThreshold != null &&
    autoCompactThreshold > 0 &&
    (!usesPresetCap || autoCompactThreshold < effectiveMaxTokens)
      ? autoCompactThreshold
      : null;
  const totalUsed = usedTokens ?? 0;
  const usedPercent =
    effectiveMaxTokens > 0 ? Math.min(100, Math.round((100 * totalUsed) / effectiveMaxTokens)) : 0;
  const space = contextSpace(totalUsed, effectiveMaxTokens, effectiveCompactAt);
  return {
    effectiveMaxTokens,
    modelMaxTokens,
    presetCap: usesPresetCap ? presetMaxContextTokens : null,
    usesPresetCap,
    effectiveCompactAt,
    usedPercent,
    space,
  };
}

export function contextSpace(used: number, capacity: number, compactAt: number | null) {
  const free = Math.max(0, capacity - used);
  const buffer =
    compactAt !== null && compactAt > 0 && compactAt < capacity
      ? Math.min(free, capacity - compactAt)
      : 0;
  return { free: free - buffer, buffer };
}

export function contextConnectors(items?: readonly ThreadStructureVisibleTurnItem[]) {
  const sources = new Map<string, ToolActivitySource>();
  for (const { item } of items ?? []) {
    if (item.toolSource?.kind === "integration") sources.set(item.toolSource.key, item.toolSource);
  }
  return [...sources.values()];
}

export function outputPath(candidate: string): string | null {
  let value = candidate.trim();
  if (/^file:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      value =
        (url.hostname ? "//" + url.hostname : "") +
        decodeURIComponent(url.pathname).replace(/^\/(?=[A-Za-z]:\/)/, "");
    } catch {
      return null;
    }
  } else if (/^[a-z][\w+.-]+:/i.test(value)) return null;
  value = value.replace(/\\/g, "/").replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/i, "");
  return /\.(md|txt|pdf|html|json|csv|py|ts|tsx|js|jsx|css|scss|sql|sh|ps1|yaml|yml|xml|toml|rs|go|java|c|cpp|h|docx|xlsx)$/i.test(
    value,
  ) && !/(?:^|\/)(?:node_modules|\.git|\.coop|server\.asar|antigravity-acp)(?:\/|$)/i.test(value)
    ? value
    : null;
}
type Message = Pick<ThreadStructure["messages"][number], "role" | "streaming" | "text">;
const links = new WeakMap<Message, readonly string[]>();
export function contextOutputs(
  items?: readonly ThreadStructureVisibleTurnItem[],
  messages?: readonly Message[],
) {
  const paths = new Map<string, { name: string; fullPath: string }>();
  function add(raw: string) {
    const fullPath = outputPath(raw);
    if (fullPath)
      paths.set(/^(?:[A-Za-z]:|\/\/)/.test(fullPath) ? fullPath.toLowerCase() : fullPath, {
        name: fullPath.split("/").at(-1)!,
        fullPath,
      });
  }
  for (const { item } of items ?? []) {
    if (item.type !== "file_change") continue;
    add(item.fileName);
    for (const change of item.changes ?? []) add(change.path);
  }
  for (const message of messages ?? []) {
    if (message.role !== "assistant" || message.streaming) continue;
    let found = links.get(message);
    if (!found) {
      found = Array.from(message.text.matchAll(/\[[^\]]*\]\(([^)\n]+)\)/g), (m) => m[1]!);
      links.set(message, found);
    }
    for (const link of found) add(link);
  }
  return [...paths.values()];
}
