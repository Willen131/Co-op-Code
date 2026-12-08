import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  type McpToolLoadingMode,
  type UnifiedSettings,
} from "@coop-code/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "../../index.css";
import { render } from "../../../test/render";
import type { ScopedSettingsPatch } from "./scopedSettings";

const state = vi.hoisted(() => ({
  mode: "smart" as McpToolLoadingMode,
  updateSettings: vi.fn<(patch: ScopedSettingsPatch) => void>(),
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: ((selector?: (settings: UnifiedSettings) => unknown) => {
    const merged: UnifiedSettings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      mcpToolLoadingMode: state.mode,
    };
    return selector ? selector(merged) : merged;
  }) as never,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => state.updateSettings,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsRow: ({ title, description, control, resetAction }) => (
    <div>
      <h3>{title}</h3>
      {description ? <div>{description}</div> : null}
      {control}
      {resetAction}
    </div>
  ),
}));

import { McpToolLoadingModeSetting } from "./McpToolLoadingModeSetting";
import { PresetEditorDialog } from "./PresetEditorDialog";
import { createEmptyPresetDraft } from "./PresetsSettingsPanel.logic";

function setup() {
  state.mode = DEFAULT_SERVER_SETTINGS.mcpToolLoadingMode;
  state.updateSettings.mockReset().mockImplementation((patch) => {
    if (patch.mcpToolLoadingMode) {
      state.mode = patch.mcpToolLoadingMode;
    }
  });
}

describe("McpToolLoadingModeSetting", () => {
  it("shows smart mode by default, switches to eager, and resets back to smart", async () => {
    setup();
    await using screen = await render(<McpToolLoadingModeSetting />);

    const select = screen.getByRole("combobox", { name: "Built-in tool loading strategy" });
    const reset = screen.getByRole("button", {
      name: "Reset built-in tool loading strategy to default",
    });

    await expect
      .element(select)
      .toHaveTextContent("Smart on-demand loading (recommended, saves 80%+ context)");
    await expect.element(reset).not.toBeInTheDocument();

    await select.click();
    await page.getByRole("option", { name: "Always load all tools" }).click();

    expect(state.updateSettings).toHaveBeenCalledExactlyOnceWith({
      mcpToolLoadingMode: "eager",
    });
    await screen.rerender(<McpToolLoadingModeSetting />);

    await expect.element(select).toHaveTextContent("Always load all tools");
    await expect.element(reset).toBeVisible();

    await reset.click();

    expect(state.updateSettings).toHaveBeenLastCalledWith({
      mcpToolLoadingMode: "smart",
    });
    await screen.rerender(<McpToolLoadingModeSetting />);

    await expect
      .element(select)
      .toHaveTextContent("Smart on-demand loading (recommended, saves 80%+ context)");
    await expect.element(reset).not.toBeInTheDocument();
  });

  it("has 0px horizontal overflow at 1280px and 390px viewports for settings and preset editor", async () => {
    setup();
    const draft = createEmptyPresetDraft(null, []);
    for (const [width, height] of [
      [1280, 800],
      [390, 844],
    ] as const) {
      await page.viewport(width, height);
      {
        await using settingsScreen = await render(
          <div className="w-full max-w-full overflow-x-hidden p-4">
            <McpToolLoadingModeSetting />
          </div>,
        );
        await expect
          .element(settingsScreen.getByRole("combobox", { name: "Built-in tool loading strategy" }))
          .toBeVisible();
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
          document.documentElement.clientWidth,
        );
      }

      {
        await using _presetScreen = await render(
          <PresetEditorDialog
            environmentId={EnvironmentId.make("env-viewport-test")}
            initialDraft={draft}
            existingPresets={[]}
            instanceEntries={[]}
            enabledInstanceIds={new Set()}
            settings={DEFAULT_UNIFIED_SETTINGS}
            providers={[]}
            defaultCandidate={null}
            onSave={vi.fn()}
            onClose={vi.fn()}
          />,
        );
        await expect.element(page.getByText("Preload extension tools on first turn")).toBeVisible();
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
          document.documentElement.clientWidth,
        );
      }
    }
  });
});
