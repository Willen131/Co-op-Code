import { assert, describe, it } from "@effect/vitest";

import {
  COOP_CODE_DEVICE_TOOL_INSTRUCTIONS,
  COOP_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  COOP_CODE_ORCHESTRATION_INSTRUCTIONS,
  coopAcpPromptWithInstructions,
  coopOrchestrationPrompt,
  coopOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("Co-op Code device instructions", () => {
  it("route device work through device_open and give Claude the line that loads the tools", () => {
    for (const intent of ["`device_list`", "`device_open`", "`agent-device`", "ssh", "`hostId`"]) {
      assert.include(COOP_CODE_DEVICE_TOOL_INSTRUCTIONS, intent);
    }
    assert.notInclude(COOP_CODE_DEVICE_TOOL_INSTRUCTIONS, "ToolSearch");
    const loadLine =
      " Load them with ToolSearch `select:mcp__coop-code__device_list,mcp__coop-code__device_open,mcp__coop-code__device_screenshot,mcp__coop-code__device_close`.";
    assert.include(COOP_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, loadLine);
    assert.equal(
      COOP_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH.replace(loadLine, ""),
      COOP_CODE_DEVICE_TOOL_INSTRUCTIONS,
    );
  });

  it("open the app before the returned command's snapshots, screenshots and input", () => {
    assert.include(
      COOP_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "its snapshots, screenshots and input need `open <app>` first,",
    );
  });

  it("keep the failure rule from taking over or closing a session another thread holds", () => {
    // agent-device's DEVICE_IN_USE advice is to rerun with the owner's --session or close it first.
    assert.include(
      COOP_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "follow its advice once, but never reuse or close another session; if it still fails,",
    );
  });

  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(coopOrchestrationSystemPrompt(true, true), COOP_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(coopOrchestrationSystemPrompt(true, false), "## Co-op Code devices");
    assert.isUndefined(coopOrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      coopOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasCoopMcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), COOP_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## Co-op Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      coopOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasCoopMcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), COOP_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), COOP_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasCoopMcp: true, hasDeviceTools: false } as const;
    const withDevices = coopAcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, COOP_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      coopAcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(
      coopAcpPromptWithInstructions({ prompt: "Hi.", state }),
      "## Co-op Code devices",
    );
  });
});
