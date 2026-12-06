import { ProviderInstanceId, type AgentPreset } from "@coop-code/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  expandComposerPresetDelegationPrompt,
  matchComposerPresetItems,
  resolveComposerPreset,
} from "./composerPresetMentions";

const PRESETS: readonly AgentPreset[] = [
  {
    id: "sec-audit",
    name: "Security Audit",
    modelSelection: {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-sonnet-4-6",
    },
    readOnly: true,
    maxContextTokens: 64_000,
    maxTurnsFallback: 15,
    instructions: "Focus on auth boundaries.",
  },
  {
    id: "fast-fix",
    name: "Fast Fix",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    readOnly: false,
    maxContextTokens: null,
    maxTurnsFallback: 15,
    instructions: "",
  },
];

describe("composerPresetMentions", () => {
  it("resolves presets by id or name and ranks menu candidates", () => {
    expect(resolveComposerPreset(PRESETS, "sec-audit")?.name).toBe("Security Audit");
    expect(resolveComposerPreset(PRESETS, "Fast Fix")?.id).toBe("fast-fix");
    expect(resolveComposerPreset(PRESETS, "missing")).toBeNull();

    const matches = matchComposerPresetItems(PRESETS, "sec");
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      id: "preset:sec-audit",
      type: "preset",
      label: "*Security Audit",
    });
  });

  it("expands preset:<id> into one-off delegate_task instructions with &model override and $skills stacking", () => {
    const basic = expandComposerPresetDelegationPrompt(
      "preset:sec-audit Audit the auth middleware",
      PRESETS,
    );
    expect(basic).toContain("*Security Audit Audit the auth middleware");
    expect(basic).toContain('`presetId: "sec-audit"`');
    expect(basic).not.toContain("target:");
    expect(basic).not.toContain("skills:");

    const combined = expandComposerPresetDelegationPrompt(
      "Delegate to model:codex/gpt-5.4-mini with preset:sec-audit and $owasp-top10",
      PRESETS,
    );
    expect(combined).toContain('`presetId: "sec-audit"`');
    expect(combined).toContain('`target: { providerInstanceId: "codex", model: "gpt-5.4-mini" }`');
    expect(combined).toContain('`skills: ["owasp-top10"]`');
  });

  it("leaves prompts without known presets untouched", () => {
    const raw = "2 * 3 = 6 and *unknown_token stays plain";
    expect(expandComposerPresetDelegationPrompt(raw, PRESETS)).toBe(raw);
  });
});
