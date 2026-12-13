import { assert, describe, it } from "@effect/vitest";

import { ProviderInstanceId } from "@coop-code/contracts";
import {
  COOP_CODE_BROWSER_TOOL_INSTRUCTIONS,
  COOP_CODE_DEVICE_TOOL_INSTRUCTIONS,
  COOP_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  COOP_CODE_FOLDERLESS_SANDBOX_INSTRUCTIONS,
  COOP_CODE_ORCHESTRATION_INSTRUCTIONS,
  COOP_CODE_ORCHESTRATION_SECTIONS,
  COOP_CODE_TIERED_GATEWAY_INSTRUCTIONS,
  coopAcpPromptWithInstructions,
  coopOrchestrationPrompt,
  coopOrchestrationSectionsForProfile,
  coopOrchestrationSystemPrompt,
  coopTieredGatewayInstructionsForProfile,
  formatGlobalMemorySection,
  formatProjectMemorySection,
  shouldIncludeBrowserInstructionsForProfile,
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
    assert.notInclude(withDevices, COOP_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.notInclude(withDevices, "## Co-op Code browser");

    const toggledPlan = coopAcpPromptWithInstructions({
      prompt: "Plan the change.",
      state: { ...state, interactionMode: "plan" },
      previousState: state,
    });
    assert.include(toggledPlan, "## Co-op Code interaction mode: Plan");
    assert.notInclude(toggledPlan, COOP_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.notInclude(toggledPlan, "## Co-op Code browser");

    assert.equal(
      coopAcpPromptWithInstructions({
        prompt: "No-op disable.",
        state,
        previousState: { ...state, hasDeviceTools: true },
      }),
      "No-op disable.",
    );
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
      "`update_steps`",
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
      formatGlobalMemorySection("# Global Memory\n\n<!-- placeholder -->\n-\n*  "),
    );
    assert.isUndefined(formatProjectMemorySection("## Project Memory\n<!-- notes -->\n"));
    assert.equal(
      formatProjectMemorySection("<!-- note -->\n# Project Memory\n- Keep pure"),
      "## Project Memory\n\n<!-- note -->\n# Project Memory\n- Keep pure",
    );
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

  it("trims sections and bytes across readonly_leaf, smart_tiered, and full_eager profiles", () => {
    const full = coopOrchestrationSystemPrompt(true, true, {
      mountedProfile: { tier: "full_eager", prewarmedGroups: [] },
    })!;
    const smartDefault = coopOrchestrationSystemPrompt(true, true, {
      mountedProfile: { tier: "smart_tiered", prewarmedGroups: [] },
    })!;
    const smartPrewarmed = coopOrchestrationSystemPrompt(true, true, {
      mountedProfile: { tier: "smart_tiered", prewarmedGroups: ["preview", "devices"] },
    })!;
    const readOnlyLeaf = coopOrchestrationSystemPrompt(true, true, {
      mountedProfile: { tier: "readonly_leaf", prewarmedGroups: [] },
    })!;

    assert.equal(full, coopOrchestrationSystemPrompt(true, true));
    assert.include(full, "### Visuals and preview");
    assert.include(full, "## Co-op Code devices");

    assert.notInclude(smartDefault, "### Visuals and preview");
    assert.notInclude(smartDefault, "## Co-op Code devices");
    assert.include(smartDefault, COOP_CODE_TIERED_GATEWAY_INSTRUCTIONS);
    assert.isBelow(Buffer.byteLength(smartDefault, "utf8"), Buffer.byteLength(full, "utf8"));

    assert.include(smartPrewarmed, "### Visuals and preview");
    assert.include(smartPrewarmed, "## Co-op Code browser");
    assert.include(smartPrewarmed, "## Co-op Code devices");
    assert.include(
      smartPrewarmed,
      coopTieredGatewayInstructionsForProfile({
        tier: "smart_tiered",
        prewarmedGroups: ["preview", "devices"],
      }),
    );
    assert.notInclude(smartPrewarmed, COOP_CODE_TIERED_GATEWAY_INSTRUCTIONS);
    assert.notInclude(smartDefault, "## Co-op Code browser");
    assert.notInclude(full, "## Co-op Code browser");

    const smartBrowserOnly = coopOrchestrationSystemPrompt(true, true, {
      mountedProfile: { tier: "smart_tiered", prewarmedGroups: ["browser"] },
    })!;
    const smartPreviewOnly = coopOrchestrationSystemPrompt(true, true, {
      mountedProfile: { tier: "smart_tiered", prewarmedGroups: ["preview"] },
    })!;
    assert.equal(smartBrowserOnly, smartPreviewOnly);
    assert.include(smartBrowserOnly, "### Visuals and preview");
    assert.include(smartBrowserOnly, COOP_CODE_BROWSER_TOOL_INSTRUCTIONS.trim());
    assert.include(smartBrowserOnly, "`preview_status`");
    assert.notInclude(smartBrowserOnly, '"browser"');
    assert.notInclude(smartBrowserOnly, '"preview"');
    assert.include(smartBrowserOnly, '"devices"');

    const smartDevicesOnly = coopTieredGatewayInstructionsForProfile({
      tier: "smart_tiered",
      prewarmedGroups: ["devices"],
    });
    assert.include(smartDevicesOnly, "`device_list`");
    assert.notInclude(smartDevicesOnly, '"devices"');
    assert.include(smartDevicesOnly, '"browser"');
    assert.include(smartDevicesOnly, '"preview"');

    const smartAllPrewarmed = coopTieredGatewayInstructionsForProfile({
      tier: "smart_tiered",
      prewarmedGroups: ["browser", "preview", "devices"],
    });
    assert.include(smartAllPrewarmed, "threads, git/PR/issues");
    assert.notInclude(smartAllPrewarmed, '"browser"');
    assert.notInclude(smartAllPrewarmed, '"preview"');
    assert.notInclude(smartAllPrewarmed, '"devices"');

    assert.equal(
      coopTieredGatewayInstructionsForProfile({ tier: "smart_tiered", prewarmedGroups: [] }),
      COOP_CODE_TIERED_GATEWAY_INSTRUCTIONS,
    );
    assert.equal(
      shouldIncludeBrowserInstructionsForProfile(true, {
        tier: "smart_tiered",
        prewarmedGroups: ["preview"],
      }),
      true,
    );
    assert.equal(
      shouldIncludeBrowserInstructionsForProfile(true, {
        tier: "smart_tiered",
        prewarmedGroups: ["browser"],
      }),
      true,
    );
    assert.include(
      coopOrchestrationPrompt({
        prompt: "Open https://example.com",
        hasCoopMcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
        mountedProfile: { tier: "smart_tiered", prewarmedGroups: ["preview"] },
      }),
      "## Co-op Code browser",
    );

    assert.notInclude(readOnlyLeaf, "### Visuals and preview");
    assert.notInclude(readOnlyLeaf, "## Co-op Code devices");
    assert.notInclude(readOnlyLeaf, "delegate_task");
    assert.notInclude(readOnlyLeaf, "coop_thread_launch");
    assert.notInclude(readOnlyLeaf, "coop_tool_help");
    assert.include(readOnlyLeaf, "`task_plan`");
    assert.isBelow(
      Buffer.byteLength(readOnlyLeaf, "utf8"),
      Buffer.byteLength(smartDefault, "utf8") / 3,
    );

    const acpSmart = coopAcpPromptWithInstructions({
      prompt: "Refactor parser",
      state: {
        interactionMode: "default",
        hasCoopMcp: true,
        hasDeviceTools: true,
        mountedProfile: { tier: "smart_tiered", prewarmedGroups: [] },
      },
    });
    assert.notInclude(acpSmart, "## Co-op Code browser");
    assert.notInclude(acpSmart, "## Co-op Code devices");
    assert.notInclude(acpSmart, "### Visuals and preview");
    assert.include(acpSmart, "coop_tool_help");

    const acpBrowserPrewarmed = coopAcpPromptWithInstructions({
      prompt: "Open localhost",
      state: {
        interactionMode: "default",
        hasCoopMcp: true,
        hasDeviceTools: true,
        mountedProfile: { tier: "smart_tiered", prewarmedGroups: ["browser", "preview"] },
      },
    });
    assert.include(acpBrowserPrewarmed, "## Co-op Code browser");
    assert.include(acpBrowserPrewarmed, "### Visuals and preview");
    assert.notInclude(acpBrowserPrewarmed, "## Co-op Code devices");

    for (const profile of [
      { tier: "readonly_leaf" as const, prewarmedGroups: [] },
      { tier: "smart_tiered" as const, prewarmedGroups: [] },
      {
        tier: "smart_tiered" as const,
        prewarmedGroups: ["browser", "preview", "devices"] as Array<
          "browser" | "preview" | "devices"
        >,
      },
      { tier: "full_eager" as const, prewarmedGroups: [] },
    ]) {
      for (const section of coopOrchestrationSectionsForProfile(profile)) {
        assert.isBelow(Buffer.byteLength(section, "utf8"), 4_000);
      }
    }
  });

  it("exports concise folderless sandbox instructions without altering static baseline prompts", () => {
    assert.equal(
      COOP_CODE_FOLDERLESS_SANDBOX_INSTRUCTIONS,
      "This is a folderless empty sandbox workspace; do not enumerate or scan host drives outside it.",
    );
    const baseline = coopOrchestrationSystemPrompt(true, false);
    assert.isDefined(baseline);
    assert.notInclude(baseline!, COOP_CODE_FOLDERLESS_SANDBOX_INSTRUCTIONS);
  });
});
