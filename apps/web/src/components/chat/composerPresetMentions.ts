import {
  collectComposerModelMentions,
  type ComposerModelMentionOccurrence,
} from "@coop-code/client-runtime/composer-model-mentions";
import type { AgentPreset } from "@coop-code/contracts";
import {
  collectComposerInlineTokens,
  type ComposerInlineToken,
} from "@coop-code/shared/composerInlineTokens";
import type { ComposerCommandItem } from "./ComposerCommandMenu";
import { matchNaturalLanguagePresetPrefix } from "./composerPresetMentionsMatcher";

type ComposerPresetCommandItem = Extract<ComposerCommandItem, { type: "preset" }>;

export function resolveComposerPreset(
  presets: ReadonlyArray<AgentPreset>,
  reference: string,
): AgentPreset | null {
  const trimmed = reference.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  return (
    presets.find((preset) => preset.id === trimmed) ??
    presets.find((preset) => preset.id.toLowerCase() === lower) ??
    presets.find((preset) => preset.name === trimmed) ??
    presets.find((preset) => preset.name.toLowerCase() === lower) ??
    null
  );
}

export function matchComposerPresetItems(
  presets: ReadonlyArray<AgentPreset>,
  query: string,
): ComposerPresetCommandItem[] {
  const normalized = query.trim().toLowerCase();
  const scored: Array<{ preset: AgentPreset; score: number }> = [];

  for (const preset of presets) {
    if (!normalized) {
      scored.push({ preset, score: 0 });
      continue;
    }
    const nameLower = preset.name.toLowerCase();
    const idLower = preset.id.toLowerCase();
    const modelLower = preset.modelSelection.model.toLowerCase();
    const instanceLower = preset.modelSelection.instanceId.toLowerCase();
    if (nameLower === normalized || idLower === normalized) {
      scored.push({ preset, score: 0 });
    } else if (nameLower.startsWith(normalized) || idLower.startsWith(normalized)) {
      scored.push({ preset, score: 1 });
    } else if (
      nameLower.includes(normalized) ||
      idLower.includes(normalized) ||
      modelLower.includes(normalized) ||
      instanceLower.includes(normalized)
    ) {
      scored.push({ preset, score: 2 });
    }
  }

  return scored
    .toSorted(
      (left, right) =>
        left.score - right.score || left.preset.name.localeCompare(right.preset.name),
    )
    .map(({ preset }) => ({
      id: `preset:${preset.id}`,
      type: "preset",
      preset,
      label: `*${preset.name}`,
      description: `${preset.modelSelection.instanceId}/${preset.modelSelection.model}`,
    }));
}

export interface AnalyzeComposerPresetSubmissionOptions {
  readonly hasAttachments?: boolean;
  readonly selectedPresetId?: string | null;
}

export type ComposerPresetSubmissionAnalysis =
  | {
      readonly kind: "passthrough";
      readonly expandedPrompt: string;
    }
  | {
      readonly kind: "ambiguous";
      readonly presetName: string;
      readonly candidates: ReadonlyArray<AgentPreset>;
    }
  | {
      readonly kind: "missing-task";
      readonly presetName: string;
    }
  | {
      readonly kind: "resolved";
      readonly preset: AgentPreset;
      readonly expandedPrompt: string;
    };

function buildPresetDelegationDirective(
  preset: AgentPreset,
  overrideModel: ComposerModelMentionOccurrence | null,
  skillNames: ReadonlyArray<string>,
): string {
  const parts = [
    `Delegate this task in a child session via \`delegate_task\` with \`presetId: "${preset.id}"\` (one-off child delegation; do not change this thread's own model or runtimeMode).`,
  ];
  if (overrideModel) {
    parts.push(
      `Pass \`target: { providerInstanceId: "${overrideModel.instanceId}", model: "${overrideModel.model}" }\` to temporarily override the preset model.`,
    );
  }
  if (skillNames.length > 0) {
    parts.push(
      `Pass \`skills: ${JSON.stringify(skillNames)}\` stacked onto the preset instructions.`,
    );
  }
  return parts.join(" ");
}

function collectMatchedExplicitPresetTokens(
  prompt: string,
  tokens: ReadonlyArray<ComposerInlineToken>,
  presets: ReadonlyArray<AgentPreset>,
): Array<{ preset: AgentPreset; start: number; end: number }> {
  const matched: Array<{ preset: AgentPreset; start: number; end: number }> = [];
  for (const token of tokens) {
    if (token.type !== "preset" || token.end > prompt.length) continue;
    const preset = resolveComposerPreset(presets, token.value);
    if (preset) matched.push({ preset, start: token.start, end: token.end });
  }
  return matched;
}

function hasSubstantiveTaskRemainder(
  prompt: string,
  stripEnd: number,
  tokens: ReadonlyArray<ComposerInlineToken>,
  modelMentions: ReadonlyArray<ComposerModelMentionOccurrence>,
): boolean {
  if (
    tokens.some(
      (token) => token.type === "mention" && token.start >= stripEnd && token.end <= prompt.length,
    )
  ) {
    return true;
  }
  const chars = prompt.slice(stripEnd).split("");
  const maskSpan = (start: number, end: number) => {
    const localStart = Math.max(0, start - stripEnd);
    const localEnd = Math.min(chars.length, end - stripEnd);
    for (let i = localStart; i < localEnd; i += 1) chars[i] = " ";
  };
  for (const token of tokens) {
    if (token.type === "skill" && token.end > stripEnd) maskSpan(token.start, token.end);
  }
  for (const mention of modelMentions) {
    if (mention.end > stripEnd) maskSpan(mention.start, mention.end);
  }
  const meaningful = chars
    .join("")
    .replace(/[\s,，.。:：;；!！?？、\-—~…()（）【】[\]{}"'“”‘’「」『』]/g, "");
  return meaningful.length > 0;
}

export function expandComposerPresetDelegationPrompt(
  prompt: string,
  presets: ReadonlyArray<AgentPreset>,
): string {
  if (!prompt.trim() || presets.length === 0) return prompt;
  const tokens = collectComposerInlineTokens(`${prompt}\n`);
  const matchedPresets = collectMatchedExplicitPresetTokens(prompt, tokens, presets);
  if (matchedPresets.length === 0) return prompt;

  let rewritten = prompt;
  for (let i = matchedPresets.length - 1; i >= 0; i -= 1) {
    const item = matchedPresets[i]!;
    rewritten = `${rewritten.slice(0, item.start)}*${item.preset.name}${rewritten.slice(item.end)}`;
  }

  const uniquePresets = Array.from(
    new Map(matchedPresets.map(({ preset }) => [preset.id, preset] as const)).values(),
  );
  const overrideModel = collectComposerModelMentions(prompt)[0] ?? null;
  const skillNames = Array.from(
    new Set(tokens.filter((token) => token.type === "skill").map((token) => token.value)),
  );
  const directives = uniquePresets.map((preset) =>
    buildPresetDelegationDirective(preset, overrideModel, skillNames),
  );

  return `${rewritten.trimEnd()}\n\n${directives.join("\n")}`;
}

export function analyzeComposerPresetSubmission(
  prompt: string,
  presets: ReadonlyArray<AgentPreset>,
  options: AnalyzeComposerPresetSubmissionOptions = {},
): ComposerPresetSubmissionAnalysis {
  if (!prompt.trim() || presets.length === 0) {
    return { kind: "passthrough", expandedPrompt: prompt };
  }
  const tokens = collectComposerInlineTokens(`${prompt}\n`);
  const explicitMatched = collectMatchedExplicitPresetTokens(prompt, tokens, presets);
  const nlMatch = matchNaturalLanguagePresetPrefix(prompt, presets);

  if (explicitMatched.length > 0) {
    if (nlMatch) {
      const sameExplicit = explicitMatched.find((item) =>
        nlMatch.candidates.some((candidate) => candidate.id === item.preset.id),
      );
      if (sameExplicit) {
        const canStripPrefix = explicitMatched.every((item) => item.start >= nlMatch.stripEnd);
        const deduplicated = canStripPrefix ? prompt.slice(nlMatch.stripEnd) : prompt;
        return {
          kind: "resolved",
          preset: sameExplicit.preset,
          expandedPrompt: expandComposerPresetDelegationPrompt(deduplicated, presets),
        };
      }
    }
    return {
      kind: "passthrough",
      expandedPrompt: expandComposerPresetDelegationPrompt(prompt, presets),
    };
  }

  if (!nlMatch) {
    return { kind: "passthrough", expandedPrompt: prompt };
  }

  const modelMentions = collectComposerModelMentions(prompt);
  if (
    !options.hasAttachments &&
    !hasSubstantiveTaskRemainder(prompt, nlMatch.stripEnd, tokens, modelMentions)
  ) {
    return { kind: "missing-task", presetName: nlMatch.presetName };
  }

  let selectedPreset: AgentPreset | null = null;
  if (nlMatch.candidates.length === 1) {
    selectedPreset = nlMatch.candidates[0]!;
  } else if (options.selectedPresetId) {
    selectedPreset =
      nlMatch.candidates.find((candidate) => candidate.id === options.selectedPresetId) ?? null;
  }

  if (!selectedPreset) {
    return {
      kind: "ambiguous",
      presetName: nlMatch.presetName,
      candidates: nlMatch.candidates,
    };
  }

  const overrideModel = modelMentions[0] ?? null;
  const skillNames = Array.from(
    new Set(tokens.filter((token) => token.type === "skill").map((token) => token.value)),
  );
  const directive = buildPresetDelegationDirective(selectedPreset, overrideModel, skillNames);
  const remainder = prompt.slice(nlMatch.stripEnd).trimEnd();
  const body = remainder.trim().length > 0 ? remainder : prompt.trimEnd();

  return {
    kind: "resolved",
    preset: selectedPreset,
    expandedPrompt: `${body}\n\n${directive}`,
  };
}
