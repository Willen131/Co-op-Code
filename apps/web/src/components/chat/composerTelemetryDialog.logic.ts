import type { PostCompactionPendingContext } from "@coop-code/client-runtime/state/context-window";
import type { ThreadStructure } from "@coop-code/client-runtime/state/shell";
import type {
  AutoCompactThresholdSource,
  OrchestrationV2Subagent,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderSkill,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@coop-code/contracts";
import { collectProviderUsageLimits, remainingPercent } from "@coop-code/shared/usageLimits";
import { formatResetsIn } from "@coop-code/shared/usageLimitsCopy";

import {
  CONTEXT_USAGE_COLOR_CRITICAL,
  CONTEXT_USAGE_COLOR_NORMAL,
  CONTEXT_USAGE_COLOR_WARNING,
  computeContextUsagePill,
  type ContextUsageTone,
} from "./ContextUsageMiniPill";
import type { ComposerTelemetryModel } from "./composerTelemetry.logic";
import {
  formatAutoCompactThresholdSourceLabel,
  resolveThreadContextBudget,
} from "./threadDetailsContext.logic";

export type TelemetryDialogTurnItem = ThreadStructure["turnItems"][number];
type MessageResolver = Parameters<typeof formatResetsIn>[2];

const MAX_USAGE_LIMIT_CARDS = 6;
const MAX_ESTIMATE_CHARS = 400_000;

const READ_SEARCH_TOOL_RE =
  /(?:read|search|grep|glob|find|list|view|inspect|outline|dir|ls|cat|fetch|web|browse)/i;
const TERMINAL_TOOL_RE = /(?:^|_|-)(?:bash|shell|terminal|command|cmd|exec|run)(?:$|_|-)/i;
const EDIT_WRITE_TOOL_RE =
  /(?:edit|write|patch|replace|create_file|delete_file|apply_diff|multi_replace)/i;
const SUBAGENT_MCP_TOOL_RE = /(?:subagent|delegate|swarm|workflow|mcp)/i;

export interface TelemetryDialogContextWindow {
  readonly usedTokens?: number | null | undefined;
  readonly maxTokens?: number | null | undefined;
  readonly autoCompactThreshold?: number | null | undefined;
  readonly autoCompactThresholdSource?: AutoCompactThresholdSource | null | undefined;
  readonly compactsAutomatically?: boolean | null | undefined;
}

export interface ComposerTelemetryDialogLogicInput {
  readonly model: ComposerTelemetryModel;
  readonly isSubagentThread?: boolean | undefined;
  readonly contextWindow?: TelemetryDialogContextWindow | null | undefined;
  readonly postCompactionPending?: PostCompactionPendingContext | null | undefined;
  readonly modelMaxContextTokens?: number | null | undefined;
  readonly presetMaxContextTokens?: number | null | undefined;
  readonly turnItems?: ReadonlyArray<TelemetryDialogTurnItem> | undefined;
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent> | undefined;
  readonly activeProviderInstanceId?: ProviderInstanceId | null | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
  readonly skills?: ReadonlyArray<ServerProviderSkill> | undefined;
  readonly now: number;
  readonly resolveMessage?: MessageResolver | undefined;
}

export interface TokenBreakdownRow {
  readonly id: "cached_input" | "uncached_input" | "output" | "main_thread" | "subagents";
  readonly tokens: number;
  readonly percent: number;
  readonly percentLabel: string;
  readonly color: string;
}

export interface UsageLimitWindowCard {
  readonly key: string;
  readonly providerLabel: string;
  readonly showProviderLabel: boolean;
  readonly windowLabel: string;
  readonly remainingPercent: number;
  readonly tone: ContextUsageTone;
  readonly fillColor: string;
  readonly resetsLabel: string | null;
}

export interface ToolDistributionBucket {
  readonly id: "file_read_search" | "terminal_commands" | "code_edits_writes" | "subagents_mcp";
  readonly count: number;
  readonly estimatedTokens: number;
  readonly additions: number;
  readonly deletions: number;
}

export interface LatestCompactionSummary {
  readonly beforeTokenCount: number | null;
  readonly afterTokenCount: number | null;
  readonly savedTokens: number | null;
  readonly savedPercentLabel: string | null;
}

function toPercent(part: number, total: number): number {
  if (total <= 0 || part <= 0) return 0;
  return Math.min(100, Math.max(0, (part / total) * 100));
}

function toneForRemainingPercent(remaining: number): {
  readonly tone: ContextUsageTone;
  readonly fillColor: string;
} {
  if (remaining >= 35) {
    return { tone: "normal", fillColor: CONTEXT_USAGE_COLOR_NORMAL };
  }
  if (remaining >= 15) {
    return { tone: "warning", fillColor: CONTEXT_USAGE_COLOR_WARNING };
  }
  return { tone: "critical", fillColor: CONTEXT_USAGE_COLOR_CRITICAL };
}

function estimateValueChars(value: unknown, depth = 0): number {
  if (value == null || depth > 3) return 0;
  if (typeof value === "string") return Math.min(value.length, MAX_ESTIMATE_CHARS);
  if (typeof value === "number" || typeof value === "boolean") return String(value).length;
  if (Array.isArray(value)) {
    let total = 0;
    for (const entry of value) {
      total += estimateValueChars(entry, depth + 1);
      if (total >= MAX_ESTIMATE_CHARS) return MAX_ESTIMATE_CHARS;
    }
    return total;
  }
  if (typeof value === "object") {
    let total = 0;
    for (const entry of Object.values(value)) {
      total += estimateValueChars(entry, depth + 1);
      if (total >= MAX_ESTIMATE_CHARS) return MAX_ESTIMATE_CHARS;
    }
    return total;
  }
  return 0;
}

function buildUsageLimitCards(input: {
  readonly activeProviderInstanceId?: ProviderInstanceId | null | undefined;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly now: number;
  readonly resolveMessage?: MessageResolver | undefined;
}): {
  readonly cards: readonly UsageLimitWindowCard[];
  readonly unavailableMessage: string | null;
} {
  const rawEntries: Array<{
    readonly key: string;
    readonly providerId: string;
    readonly providerLabel: string;
    readonly window: ServerProviderUsageWindow;
  }> = [];
  const seenProviderIds = new Set<string>();
  const seenKeys = new Set<string>();

  const pushWindows = (
    providerId: string,
    providerLabel: string,
    windows: readonly ServerProviderUsageWindow[],
  ) => {
    for (const window of windows) {
      const key = `${providerId}:${window.id}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      rawEntries.push({ key, providerId, providerLabel, window });
    }
  };

  const activeId = input.activeProviderInstanceId ?? null;
  if (activeId !== null && input.providers.length > 0) {
    const report = collectProviderUsageLimits(activeId, input.providers, input.sources, input.now);
    if (report) {
      const sortedAccounts = [...report.accounts].sort(
        (left, right) =>
          Number(right.instanceId === activeId) - Number(left.instanceId === activeId),
      );
      for (const account of sortedAccounts) {
        const providerId = account.instanceId ?? account.id;
        seenProviderIds.add(providerId);
        if (account.limits.windows.length === 0) continue;
        const providerLabel = account.displayName?.trim() || account.label;
        pushWindows(providerId, providerLabel, account.limits.windows);
      }
    }
  }

  for (const provider of input.providers) {
    if (!provider.enabled || !provider.installed) continue;
    if (seenProviderIds.has(provider.instanceId)) continue;
    const windows = provider.usageLimits?.windows ?? [];
    if (windows.length === 0) continue;
    seenProviderIds.add(provider.instanceId);
    const providerLabel = provider.displayName?.trim() || String(provider.driver);
    pushWindows(provider.instanceId, providerLabel, windows);
  }

  const distinctProviders = new Set(rawEntries.map((entry) => entry.providerId));
  const showProviderLabel = distinctProviders.size > 1;
  const cards = rawEntries.slice(0, MAX_USAGE_LIMIT_CARDS).map((entry): UsageLimitWindowCard => {
    const remaining = remainingPercent(entry.window);
    const { tone, fillColor } = toneForRemainingPercent(remaining);
    return {
      key: entry.key,
      providerLabel: entry.providerLabel,
      showProviderLabel,
      windowLabel: entry.window.label,
      remainingPercent: remaining,
      tone,
      fillColor,
      resetsLabel: formatResetsIn(entry.window, input.now, input.resolveMessage),
    };
  });

  const selectedProvider =
    activeId !== null
      ? input.providers.find((provider) => provider.instanceId === activeId)
      : undefined;
  const unavailableMessage =
    cards.length === 0 ? (selectedProvider?.usageLimits?.unavailable?.message ?? null) : null;

  return { cards, unavailableMessage };
}

function classifyDynamicTool(
  item: Extract<TelemetryDialogTurnItem, { readonly type: "dynamic_tool" }>,
): ToolDistributionBucket["id"] {
  if (item.toolSource?.kind === "integration") return "subagents_mcp";
  const name = item.toolName ?? "";
  if (SUBAGENT_MCP_TOOL_RE.test(name)) return "subagents_mcp";
  if (EDIT_WRITE_TOOL_RE.test(name)) return "code_edits_writes";
  if (TERMINAL_TOOL_RE.test(name)) return "terminal_commands";
  if (READ_SEARCH_TOOL_RE.test(name)) return "file_read_search";
  return "subagents_mcp";
}

function buildToolDistribution(
  turnItems: readonly TelemetryDialogTurnItem[],
  subagents: readonly OrchestrationV2Subagent[],
): readonly ToolDistributionBucket[] {
  const counts = {
    file_read_search: { count: 0, chars: 0, additions: 0, deletions: 0 },
    terminal_commands: { count: 0, chars: 0, additions: 0, deletions: 0 },
    code_edits_writes: { count: 0, chars: 0, additions: 0, deletions: 0 },
    subagents_mcp: { count: 0, chars: 0, additions: 0, deletions: 0 },
  };
  const seenSubagentIds = new Set<string>();

  for (const item of turnItems) {
    switch (item.type) {
      case "file_search":
        counts.file_read_search.count += 1;
        counts.file_read_search.chars +=
          estimateValueChars(item.pattern) + estimateValueChars(item.results);
        break;
      case "web_search":
        counts.file_read_search.count += 1;
        counts.file_read_search.chars +=
          estimateValueChars(item.patterns) + estimateValueChars(item.results);
        break;
      case "command_execution":
        counts.terminal_commands.count += 1;
        counts.terminal_commands.chars +=
          estimateValueChars(item.input) + estimateValueChars(item.output);
        break;
      case "file_change":
        counts.code_edits_writes.count += 1;
        counts.code_edits_writes.additions += item.additions ?? 0;
        counts.code_edits_writes.deletions += item.deletions ?? 0;
        counts.code_edits_writes.chars +=
          estimateValueChars(item.diffStr) + estimateValueChars(item.newStr);
        break;
      case "subagent":
        counts.subagents_mcp.count += 1;
        seenSubagentIds.add(item.subagentId);
        counts.subagents_mcp.chars +=
          estimateValueChars(item.prompt) + estimateValueChars(item.result);
        break;
      case "dynamic_tool": {
        const bucket = classifyDynamicTool(item);
        counts[bucket].count += 1;
        counts[bucket].chars += estimateValueChars(item.input) + estimateValueChars(item.output);
        break;
      }
      default:
        break;
    }
  }

  for (const subagent of subagents) {
    if (seenSubagentIds.has(subagent.id)) continue;
    counts.subagents_mcp.count += 1;
    counts.subagents_mcp.chars +=
      estimateValueChars(subagent.prompt) + estimateValueChars(subagent.result);
  }

  const order: readonly ToolDistributionBucket["id"][] = [
    "file_read_search",
    "terminal_commands",
    "code_edits_writes",
    "subagents_mcp",
  ];
  return order.map((id) => {
    const entry = counts[id];
    return {
      id,
      count: entry.count,
      estimatedTokens: entry.chars > 0 ? Math.max(1, Math.round(entry.chars / 4)) : 0,
      additions: entry.additions,
      deletions: entry.deletions,
    };
  });
}

function buildSkillsAndCompaction(
  turnItems: readonly TelemetryDialogTurnItem[],
  skills: readonly ServerProviderSkill[],
): {
  readonly enabledSkillNames: readonly string[];
  readonly triggeredSkillNames: readonly string[];
  readonly latestCompaction: LatestCompactionSummary | null;
} {
  const enabledSkills = skills.filter((skill) => skill.enabled);
  const enabledSkillNames = enabledSkills.map((skill) => skill.displayName ?? skill.name);
  const skillMatchers = enabledSkills.map((skill) => ({
    label: skill.displayName ?? skill.name,
    nameLower: skill.name.toLowerCase(),
    pathLower: skill.path.replace(/\\/g, "/").toLowerCase(),
  }));

  const triggeredSet = new Set<string>();
  let latestCompactionItem: Extract<
    TelemetryDialogTurnItem,
    { readonly type: "compaction" }
  > | null = null;

  for (const item of turnItems) {
    if (item.type === "compaction" && item.status === "completed") {
      if (
        latestCompactionItem === null ||
        item.beforeTokenCount !== undefined ||
        item.afterTokenCount !== undefined
      ) {
        latestCompactionItem = item;
      }
    }
    if (skillMatchers.length === 0) continue;
    if (item.type === "user_message" && item.text.length > 0) {
      const lowerText = item.text.toLowerCase();
      for (const matcher of skillMatchers) {
        if (
          lowerText.includes(`$${matcher.nameLower}`) ||
          lowerText.includes(`/${matcher.nameLower}`)
        ) {
          triggeredSet.add(matcher.label);
        }
      }
    } else if (item.type === "dynamic_tool") {
      const toolNameLower = (item.toolName ?? "").toLowerCase();
      const inputStr =
        typeof item.input === "string" ? item.input : JSON.stringify(item.input ?? "");
      const inputLower = inputStr.replace(/\\/g, "/").toLowerCase();
      for (const matcher of skillMatchers) {
        if (
          (toolNameLower.includes("skill") && inputLower.includes(matcher.nameLower)) ||
          inputLower.includes(matcher.pathLower)
        ) {
          triggeredSet.add(matcher.label);
        }
      }
    }
  }

  let latestCompaction: LatestCompactionSummary | null = null;
  if (latestCompactionItem !== null) {
    const before = latestCompactionItem.beforeTokenCount ?? null;
    const after = latestCompactionItem.afterTokenCount ?? null;
    const savedTokens = before !== null && after !== null ? Math.max(0, before - after) : null;
    const savedPercentLabel =
      before !== null && before > 0 && savedTokens !== null
        ? `${Math.round((savedTokens / before) * 100)}%`
        : null;
    latestCompaction = {
      beforeTokenCount: before,
      afterTokenCount: after,
      savedTokens,
      savedPercentLabel,
    };
  }

  return {
    enabledSkillNames,
    triggeredSkillNames: [...triggeredSet],
    latestCompaction,
  };
}

export function deriveComposerTelemetryDialogModel(input: ComposerTelemetryDialogLogicInput) {
  const { model } = input;
  const isSubagent = input.isSubagentThread === true;

  const cacheHitRateLabel =
    model.totalInputTokens > 0
      ? `${Math.min(100, Math.max(0, (Math.min(model.totalCachedInputTokens, model.totalInputTokens) / model.totalInputTokens) * 100)).toFixed(1)}%`
      : null;

  const usedTokens = input.contextWindow?.usedTokens ?? null;
  const isCompactedPending = usedTokens === null && input.postCompactionPending != null;
  const modelMaxTokens =
    input.contextWindow?.maxTokens ??
    (isCompactedPending ? input.postCompactionPending?.maxTokens : null) ??
    input.modelMaxContextTokens ??
    0;
  const rawCompactAt = isCompactedPending
    ? input.postCompactionPending?.compactsAutomatically === false
      ? null
      : (input.postCompactionPending?.autoCompactThreshold ?? null)
    : input.contextWindow?.compactsAutomatically === false
      ? null
      : (input.contextWindow?.autoCompactThreshold ?? null);
  const rawCompactSource = isCompactedPending
    ? input.postCompactionPending?.autoCompactThresholdSource
    : input.contextWindow?.autoCompactThresholdSource;
  const budget = resolveThreadContextBudget({
    usedTokens,
    modelMaxTokens,
    presetMaxContextTokens: input.presetMaxContextTokens,
    autoCompactThreshold: rawCompactAt,
    autoCompactThresholdSource: rawCompactAt !== null ? rawCompactSource : null,
  });
  const effectiveMaxTokens = budget.effectiveMaxTokens;
  const rawContextPill = computeContextUsagePill(usedTokens, effectiveMaxTokens);
  const compactContextPill = computeContextUsagePill(usedTokens, budget.compactBudgetTokens);
  const autoCompactSourceLabel = formatAutoCompactThresholdSourceLabel(
    budget.autoCompactThresholdSource,
    input.resolveMessage,
  );
  const untilAutoCompactTokens =
    budget.effectiveCompactAt !== null && usedTokens !== null
      ? Math.max(0, budget.effectiveCompactAt - usedTokens)
      : null;

  const cachedInputTokens = Math.min(model.totalCachedInputTokens, model.totalInputTokens);
  const uncachedInputTokens = Math.max(0, model.totalInputTokens - cachedInputTokens);
  const outputTokens = model.totalOutputTokens;
  const totalTokens = model.totalTokens;

  const makeRow = (
    id: TokenBreakdownRow["id"],
    tokens: number,
    color: string,
  ): TokenBreakdownRow => {
    const percent = toPercent(tokens, totalTokens);
    return {
      id,
      tokens,
      percent,
      percentLabel: `${percent.toFixed(1)}%`,
      color,
    };
  };

  const breakdownRows: readonly TokenBreakdownRow[] = [
    makeRow("cached_input", cachedInputTokens, "var(--info)"),
    makeRow("uncached_input", uncachedInputTokens, "var(--warning)"),
    makeRow("output", outputTokens, "var(--text-secondary)"),
  ];

  const showSubagentSplit = !isSubagent && model.subagentTokens > 0;
  const ownershipRows: readonly TokenBreakdownRow[] = showSubagentSplit
    ? [
        makeRow("main_thread", model.selfTokens, CONTEXT_USAGE_COLOR_NORMAL),
        makeRow("subagents", model.subagentTokens, CONTEXT_USAGE_COLOR_WARNING),
      ]
    : [];

  const usageLimits = buildUsageLimitCards({
    activeProviderInstanceId: input.activeProviderInstanceId,
    providers: input.providers ?? [],
    sources: input.usageLimitSources ?? [],
    now: input.now,
    resolveMessage: input.resolveMessage,
  });

  const toolDistribution = buildToolDistribution(input.turnItems ?? [], input.subagents ?? []);
  const skillsAndCompaction = buildSkillsAndCompaction(input.turnItems ?? [], input.skills ?? []);

  return {
    cacheHitRateLabel,
    context: {
      hasWindow: rawContextPill.hasRatio,
      hasUsedOnly:
        !rawContextPill.hasRatio &&
        typeof usedTokens === "number" &&
        Number.isFinite(usedTokens) &&
        usedTokens > 0,
      isCompactedPending,
      beforeTokenCount: isCompactedPending
        ? (input.postCompactionPending?.beforeTokenCount ?? null)
        : null,
      usedTokens,
      maxTokens: effectiveMaxTokens,
      compactBudgetTokens: budget.compactBudgetTokens,
      ratio: rawContextPill.ratio,
      percent: rawContextPill.percent,
      precisePercentLabel: `${(rawContextPill.ratio * 100).toFixed(1)}%`,
      compactRatio: compactContextPill.ratio,
      compactPercent: compactContextPill.percent,
      compactPrecisePercentLabel: `${(compactContextPill.ratio * 100).toFixed(1)}%`,
      tone: compactContextPill.tone,
      fillColor: compactContextPill.fillColor,
      bufferTokens: budget.space.buffer,
      freeTokens: budget.space.free,
      effectiveCompactAt: budget.effectiveCompactAt,
      autoCompactThresholdSource: budget.autoCompactThresholdSource,
      autoCompactSourceLabel,
      untilAutoCompactTokens,
    },
    tokenBreakdown: {
      totalTokens,
      rows: breakdownRows,
      showSubagentSplit,
      ownershipRows,
    },
    usageLimits,
    toolDistribution,
    skillsAndCompaction,
  };
}

export type ComposerTelemetryDialogModel = ReturnType<typeof deriveComposerTelemetryDialogModel>;
