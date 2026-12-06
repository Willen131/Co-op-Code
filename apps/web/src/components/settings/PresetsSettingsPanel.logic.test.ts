import { ProviderInstanceId, type AgentPreset, type ModelSelection } from "@coop-code/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  appendModelSelectionUnique,
  createEmptyPresetDraft,
  isModelSelectionInstanceDisabled,
  moveChainItem,
  parseQuotaCooldownMinutes,
  presetToDraft,
  removeChainItem,
  slugifyPresetId,
  validatePresetDraft,
} from "./PresetsSettingsPanel.logic";

const modelA: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5",
};
const modelB: ModelSelection = {
  instanceId: ProviderInstanceId.make("claude"),
  model: "claude-sonnet-4-5",
};

describe("PresetsSettingsPanel.logic", () => {
  it("generates unique safe slugs from preset names", () => {
    const existing = new Set(["reviewer", "reviewer-2"]);
    expect(slugifyPresetId("Reviewer!", existing)).toBe("reviewer-3");
    expect(slugifyPresetId("代码 审计", existing)).toBe("代码-审计");
    expect(slugifyPresetId("   ", existing)).toBe("preset");
  });

  it("detects disabled provider instances on saved selections", () => {
    const enabled = new Set(["codex"]);
    expect(isModelSelectionInstanceDisabled(modelA, enabled)).toBe(false);
    expect(isModelSelectionInstanceDisabled(modelB, enabled)).toBe(true);
    expect(isModelSelectionInstanceDisabled(null, enabled)).toBe(false);
  });

  it("allows empty instructions and null maxContextTokens", () => {
    const draft = {
      ...createEmptyPresetDraft(modelA, []),
      id: "quick-ro",
      name: "Quick Read-Only",
      readOnly: true,
      limitContextTokens: false,
      instructions: "",
    };
    const result = validatePresetDraft(draft, []);
    expect(result).toEqual({
      ok: true,
      preset: {
        id: "quick-ro",
        name: "Quick Read-Only",
        modelSelection: modelA,
        readOnly: true,
        maxContextTokens: null,
        maxTurnsFallback: 15,
        instructions: "",
      },
    });
  });

  it("enforces >= 32000 context token cap and unique IDs", () => {
    const saved: AgentPreset = {
      id: "existing",
      name: "Existing",
      modelSelection: modelA,
      readOnly: false,
      maxContextTokens: 32_000,
      maxTurnsFallback: 15,
      instructions: "act",
    };
    const belowMin = {
      ...presetToDraft(saved),
      editingOriginalId: null,
      id: "new-id",
      limitContextTokens: true,
      maxContextTokensInput: "16000",
    };
    expect(validatePresetDraft(belowMin, [saved])).toEqual({
      ok: false,
      reason: "invalid_max_tokens",
    });

    const dupId = {
      ...presetToDraft(saved),
      editingOriginalId: null,
      id: "existing",
    };
    expect(validatePresetDraft(dupId, [saved])).toEqual({
      ok: false,
      reason: "duplicate_id",
    });
    expect(validatePresetDraft(presetToDraft(saved), [saved]).ok).toBe(true);
  });

  it("manages fallback chains and cooldown validation", () => {
    const chain = appendModelSelectionUnique([modelA], modelB);
    expect(appendModelSelectionUnique(chain, modelA)).toHaveLength(2);
    expect(moveChainItem(chain, 1, -1)).toEqual([modelB, modelA]);
    expect(removeChainItem(chain, 0)).toEqual([modelB]);
    expect(parseQuotaCooldownMinutes("15")).toBe(15);
    expect(parseQuotaCooldownMinutes("0")).toBeNull();
    expect(parseQuotaCooldownMinutes("1500")).toBeNull();
  });
});
