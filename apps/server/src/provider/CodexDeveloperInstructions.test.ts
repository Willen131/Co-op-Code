import * as NodeAssert from "node:assert/strict";

import { COOP_CODE_DEVICE_TOOL_INSTRUCTIONS } from "@coop-code/provider-core/server/orchestrationInstructions";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([undefined, { browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });
});

describe("Codex runtime context", () => {
  it("flattens multiline metadata into single-line runtime info", () => {
    const instructions = runtimeInstructions({
      model: "gpt\n5.3\ncodex",
      reasoningEffort: " high\neffort ",
    });

    NodeAssert.match(instructions, /as gpt 5\.3 codex with high effort reasoning effort/);
    NodeAssert.doesNotMatch(instructions, /<runtime_info>[^<]*\n/);
  });
});

describe("Codex orchestration context", () => {
  it("routes subagents native first, delegate_task for the rest", () => {
    const orchestration = Object.entries(buildCodexAdditionalContext({ model: "gpt-6.1-sol" }))
      .filter(([key]) => key.startsWith("coop_code_orchestration_"))
      .map(([, entry]) => entry.value)
      .join("\n");

    NodeAssert.ok(orchestration.includes("use your native tool when the child uses your provider"));
    NodeAssert.ok(orchestration.includes("`run_in_background:false`"));
    NodeAssert.ok(orchestration.includes("A native type on another provider's model"));
    NodeAssert.ok(
      orchestration.includes("Background agent: `delegate_task`, never a background `Agent`."),
    );
    NodeAssert.ok(
      orchestration.includes("Every new delegate review or re-check is a new `delegate_task`"),
    );
    NodeAssert.ok(orchestration.includes("never a `coop_thread_send`"));
    NodeAssert.ok(!orchestration.includes("inheritedOptions"));
    NodeAssert.ok(!orchestration.includes("Prefer native"));
    // The ACP terminal fallback is ACP-only; Codex agents never need it.
    NodeAssert.ok(!orchestration.includes("acp-mcp-call"));
  });
});

describe("Codex device context", () => {
  it("adds the shared device block only when the session holds device access", () => {
    const tools = (device: boolean) =>
      buildCodexAdditionalContext({ model: "gpt-6.1-sol" }, { browser: true, device })
        .coop_code_tools?.value ?? "";

    NodeAssert.ok(tools(true).includes(COOP_CODE_DEVICE_TOOL_INSTRUCTIONS));
    NodeAssert.ok(!tools(true).includes("ToolSearch"));
    NodeAssert.ok(!tools(false).includes("## Co-op Code devices"));
  });

  it("omits unprewarmed extension tool sections for smart_tiered and readonly_leaf profiles", () => {
    const smart = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: true, device: true },
      { tier: "smart_tiered", prewarmedGroups: [] },
    );
    const smartText = Object.values(smart)
      .map((entry) => entry.value)
      .join("\n");
    NodeAssert.equal(smart.coop_code_tools, undefined);
    NodeAssert.ok(!smartText.includes("### Visuals and preview"));
    NodeAssert.ok(smartText.includes("coop_tool_help"));

    const prewarmedBrowser = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: true, device: true },
      { tier: "smart_tiered", prewarmedGroups: ["browser", "preview"] },
    );
    const prewarmedBrowserText = Object.values(prewarmedBrowser)
      .map((entry) => entry.value)
      .join("\n");
    NodeAssert.ok(prewarmedBrowser.coop_code_tools?.value.includes("## Co-op Code browser"));
    NodeAssert.ok(!prewarmedBrowser.coop_code_tools?.value.includes("## Co-op Code devices"));
    NodeAssert.ok(prewarmedBrowserText.includes("### Visuals and preview"));
    NodeAssert.ok(prewarmedBrowserText.includes("`preview_status`"));
    NodeAssert.ok(!prewarmedBrowserText.includes('"browser"'));
    NodeAssert.ok(!prewarmedBrowserText.includes('"preview"'));
    NodeAssert.ok(prewarmedBrowserText.includes('"devices"'));

    const prewarmedPreviewOnly = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: true, device: true },
      { tier: "smart_tiered", prewarmedGroups: ["preview"] },
    );
    NodeAssert.deepEqual(prewarmedPreviewOnly, prewarmedBrowser);

    const prewarmedAll = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: true, device: true },
      { tier: "smart_tiered", prewarmedGroups: ["browser", "preview", "devices"] },
    );
    const prewarmedAllText = Object.values(prewarmedAll)
      .map((entry) => entry.value)
      .join("\n");
    NodeAssert.ok(prewarmedAll.coop_code_tools?.value.includes("## Co-op Code browser"));
    NodeAssert.ok(prewarmedAll.coop_code_tools?.value.includes("## Co-op Code devices"));
    NodeAssert.ok(!prewarmedAllText.includes('"browser"'));
    NodeAssert.ok(!prewarmedAllText.includes('"preview"'));
    NodeAssert.ok(!prewarmedAllText.includes('"devices"'));
    NodeAssert.ok(prewarmedAllText.includes("threads, git/PR/issues"));

    const readOnlyLeaf = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: true, device: true },
      { tier: "readonly_leaf", prewarmedGroups: [] },
    );
    const leafText = Object.values(readOnlyLeaf)
      .map((entry) => entry.value)
      .join("\n");
    NodeAssert.equal(readOnlyLeaf.coop_code_tools, undefined);
    NodeAssert.ok(!leafText.includes("delegate_task"));
    NodeAssert.ok(!leafText.includes("coop_tool_help"));
    NodeAssert.ok(leafText.includes("`task_plan`"));
  });
});

function runtimeInstructions(runtime: Parameters<typeof buildCodexAdditionalContext>[0]) {
  return buildCodexAdditionalContext(runtime).coop_code_runtime!.value;
}
