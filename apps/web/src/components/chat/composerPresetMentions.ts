import { collectComposerModelMentions } from "@coop-code/client-runtime/composer-model-mentions";
import type { AgentPreset } from "@coop-code/contracts";
import { collectComposerInlineTokens } from "@coop-code/shared/composerInlineTokens";
import type { ComposerCommandItem } from "./ComposerCommandMenu";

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

export function expandComposerPresetDelegationPrompt(
  prompt: string,
  presets: ReadonlyArray<AgentPreset>,
): string {
  if (!prompt.trim() || presets.length === 0) return prompt;
  const tokens = collectComposerInlineTokens(`${prompt}\n`);
  const matchedPresets: Array<{
    preset: AgentPreset;
    start: number;
    end: number;
  }> = [];

  for (const token of tokens) {
    if (token.type !== "preset" || token.end > prompt.length) continue;
    const preset = resolveComposerPreset(presets, token.value);
    if (preset) {
      matchedPresets.push({ preset, start: token.start, end: token.end });
    }
  }
  if (matchedPresets.length === 0) return prompt;

  let rewritten = prompt;
  for (let i = matchedPresets.length - 1; i >= 0; i -= 1) {
    const item = matchedPresets[i]!;
    rewritten = `${rewritten.slice(0, item.start)}*${item.preset.name}${rewritten.slice(item.end)}`;
  }

  const uniquePresets = Array.from(
    new Map(matchedPresets.map(({ preset }) => [preset.id, preset] as const)).values(),
  );
  const modelMentions = collectComposerModelMentions(prompt);
  const overrideModel = modelMentions[0] ?? null;
  const skillNames = Array.from(
    new Set(tokens.filter((token) => token.type === "skill").map((token) => token.value)),
  );

  const directives = uniquePresets.map((preset) => {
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
  });

  return `${rewritten.trimEnd()}\n\n${directives.join("\n")}`;
}
