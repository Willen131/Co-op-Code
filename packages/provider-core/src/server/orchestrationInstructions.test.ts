import { assert, describe, it } from "@effect/vitest";

import { ProviderInstanceId } from "@coop-code/contracts";
import {
  COOP_CODE_DEVICE_TOOL_INSTRUCTIONS,
  COOP_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  COOP_CODE_ORCHESTRATION_INSTRUCTIONS,
  COOP_CODE_ORCHESTRATION_SECTIONS,
  coopAcpPromptWithInstructions,
  coopOrchestrationPrompt,
  coopOrchestrationSystemPrompt,
  formatGlobalMemorySection,
  formatProjectMemorySection,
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

describe("Co-op Code orchestration instructions", () => {
  it("keep every orchestration section below Codex's 4,000-byte truncation limit", () => {
    for (const section of COOP_CODE_ORCHESTRATION_SECTIONS) {
      assert.isBelow(Buffer.byteLength(section, "utf8"), 4_000);
    }
  });

  it("define the 3+ step checklist trigger, plan tool priority, and completion loop", () => {
    const progressSection = COOP_CODE_ORCHESTRATION_SECTIONS[0]!;
    for (const token of [
      "3+ steps",
      "3–7 step checklist",
      "`TodoWrite`",
      "`TaskCreate`/`TaskUpdate`",
      "`update_plan`",
      "`task_plan`",
      "`in_progress`",
      "`completed`",
      '`mode: "merge"`',
    ]) {
      assert.include(progressSection, token);
    }
  });

  it("injects available presets catalog, relay rules, and capped project memory below 4,000 bytes", () => {
    const presets = [
      {
        id: "reviewer",
        name: "Code Reviewer",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex-default"),
          model: "gpt-5.4",
        },
        readOnly: true,
        maxContextTokens: 64_000,
        maxTurnsFallback: 12,
        instructions: "Audit carefully.",
      },
      {
        id: "implementer",
        name: "Implementer",
        modelSelection: {
          instanceId: ProviderInstanceId.make("claude-default"),
          model: "claude-sonnet-4-5",
        },
        readOnly: false,
        maxContextTokens: null,
        maxTurnsFallback: 15,
        instructions: "",
      },
    ];
    const hugeMemory = `- Always run targeted tests\n${"x".repeat(5_000)}`;
    const systemPrompt = coopOrchestrationSystemPrompt(true, false, {
      availablePresets: presets,
      projectMemoryMarkdown: hugeMemory,
    });
    assert.isDefined(systemPrompt);
    assert.include(
      systemPrompt,
      "- Code Reviewer (presetId: reviewer, model: codex-default/gpt-5.4, mode: read-only, maxTokens: 64000)",
    );
    assert.include(
      systemPrompt,
      "- Implementer (presetId: implementer, model: claude-default/claude-sonnet-4-5, mode: read-write, maxTokens: model-window)",
    );
    assert.include(systemPrompt, "continueFromThreadId");
    assert.include(systemPrompt, "relayIndex + 1");
    assert.include(systemPrompt, "## Project Memory");
    const memorySection = formatProjectMemorySection(hugeMemory);
    assert.isDefined(memorySection);
    assert.isBelow(Buffer.byteLength(memorySection, "utf8"), 4_000);

    const prompted = coopOrchestrationPrompt({
      prompt: "Audit auth",
      hasCoopMcp: true,
      hasDeviceTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      availablePresets: presets,
      projectMemoryMarkdown: "- Keep functions pure",
    });
    assert.include(prompted, "presetId: reviewer");
    assert.include(prompted, "## Project Memory\n\n- Keep functions pure");

    const acp = coopAcpPromptWithInstructions({
      prompt: "Audit auth",
      state: { interactionMode: "default", hasCoopMcp: true, hasDeviceTools: false },
      availablePresets: presets,
      projectMemoryMarkdown: "- Keep functions pure",
    });
    assert.include(acp, "presetId: reviewer");
    assert.include(acp, "## Project Memory");
  });

  it("emits zero extra bytes on blank memories, orders Global before Project, and truncates on UTF-8 line boundaries with dynamic memoryMaxBytes", () => {
    const baseline = coopOrchestrationSystemPrompt(true, false);
    const withBlankMemories = coopOrchestrationSystemPrompt(true, false, {
      globalMemoryMarkdown: "   \n\t  ",
      projectMemoryMarkdown: "",
      memoryMaxBytes: 8_192,
    });
    assert.equal(withBlankMemories, baseline);
    assert.isUndefined(formatGlobalMemorySection(" \n "));
    assert.isUndefined(formatProjectMemorySection(undefined));
    assert.isUndefined(
      coopOrchestrationSystemPrompt(false, false, {
        globalMemoryMarkdown: "  ",
        projectMemoryMarkdown: "\n",
      }),
    );

    const dualPrompt = coopOrchestrationSystemPrompt(true, false, {
      globalMemoryMarkdown: "- Global rule: use semicolons in PowerShell 5.1",
      projectMemoryMarkdown: "- Project rule: run vp test run on touched files",
    });
    assert.isDefined(dualPrompt);
    const globalIdx = dualPrompt.indexOf("## Global Memory");
    const projectIdx = dualPrompt.indexOf("## Project Memory");
    assert.isAbove(globalIdx, -1);
    assert.isAbove(projectIdx, globalIdx);

    const largeGlobal = `- ${"全".repeat(1_500)}\n- Keep second line intact`;
    const expandedSection = formatGlobalMemorySection(largeGlobal, 8_192);
    assert.isDefined(expandedSection);
    assert.include(expandedSection, "- Keep second line intact");
    assert.isAbove(Buffer.byteLength(expandedSection, "utf8"), 4_096);

    const multiLineUtf8 = ["- 第一条：保持完整行", `- 第二条：${"超".repeat(400)}`].join("\n");
    const lineTruncated = formatProjectMemorySection(multiLineUtf8, 1_024);
    assert.equal(lineTruncated, "## Project Memory\n\n- 第一条：保持完整行");
    assert.notInclude(lineTruncated ?? "", "\uFFFD");
  });
});
