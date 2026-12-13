import { describe, expect, it } from "vite-plus/test";

import {
  classifyToolActivity,
  deriveToolActivityPresentation,
  dynamicToolSurface,
  dynamicToolTitle,
  mergeToolActivityData,
} from "./toolActivity.ts";

describe("toolActivity", () => {
  it("classifies from kind and toolName without sniffing titles", () => {
    expect(classifyToolActivity({ data: { kind: "read" } })).toBe("read");
    expect(classifyToolActivity({ data: { toolName: "Grep" } })).toBe("search");
    expect(classifyToolActivity({ data: { toolName: "Read" } })).toBe("read");
    for (const toolName of ["github.read_file", "mongodb.find", "mcp__github__read_file"]) {
      expect(classifyToolActivity({ data: { toolName } })).toBe("other");
    }
    expect(classifyToolActivity({ title: "Find", data: {} })).toBe("other");
  });

  it("classifies Claude search tools ahead of their broad file-read request kind", () => {
    for (const toolName of ["Glob", "Grep", "LS"]) {
      expect(classifyToolActivity({ requestKind: "file-read", data: { toolName } })).toBe("search");
    }
    expect(classifyToolActivity({ requestKind: "file-read", data: { toolName: "Read" } })).toBe(
      "read",
    );
  });

  it("keeps the previous rawInput when a later update is empty and replaces it otherwise", () => {
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: {}, kind: "read" }),
    ).toEqual({
      rawInput: { path: "src/a.ts" },
      kind: "read",
    });
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: { startLine: 4 } }),
    ).toEqual({ rawInput: { startLine: 4 } });
  });

  it("recognizes computer-use REPL calls before result metadata exists", () => {
    expect(dynamicToolSurface("cua_repl.js", {})).toBe("computer");
    for (const name of ["node_repl.js", "js"]) {
      expect(dynamicToolSurface(name, { code: "await sky.get_app_state(app);" })).toBe("computer");
      expect(dynamicToolSurface(name, { code: "const sky = await import('@oai/sky');" })).toBe(
        "computer",
      );
      expect(dynamicToolSurface(name, { code: "await fs.readFile(path);" })).toBeUndefined();
    }
    expect(dynamicToolSurface("github.js", { code: "await sky.click(app);" })).toBeUndefined();
  });

  it("formats normalized plan tool summaries instead of raw prefixed names", () => {
    for (const name of ["update_steps", "Run update_steps"]) {
      const input = { steps: [{ title: "Compile", status: "failed" }] };
      expect(dynamicToolTitle(name, input)).toBe("Compile (0/1)");
      expect(
        deriveToolActivityPresentation({
          itemType: "dynamic_tool_call",
          title: name,
          data: { rawInput: input },
        }),
      ).toEqual({ summary: "Compile (0/1)" });
    }
    expect(
      dynamicToolTitle("Run mcp_coop-code_task_plan", {
        steps: [
          { title: "Inspect timeline", status: "completed" },
          { title: "Fix dedup", status: "in_progress" },
        ],
      }),
    ).toBe("Fix dedup (1/2)");
    expect(
      dynamicToolTitle("todowrite", {
        todos: [{ content: "Verify tests", status: "in_progress", activeForm: "Verifying tests" }],
      }),
    ).toBe("Verifying tests (0/1)");
    expect(
      dynamicToolTitle("write_todos", {
        todos: [{ content: "Audit diff", status: "pending" }],
      }),
    ).toBe("Audit diff (0/1)");
    expect(dynamicToolTitle("Run mcp_coop-code_task_plan", {})).toBe("Task plan");
    expect(
      deriveToolActivityPresentation({
        itemType: "dynamic_tool_call",
        title: "Run mcp_coop-code_task_plan",
        data: {
          toolName: "mcp_coop-code_task_plan",
          rawInput: {
            toolSummary: "Updating audit checklist",
            steps: [{ title: "Step 1", status: "in_progress" }],
          },
        },
      }),
    ).toEqual({ summary: "Updating audit checklist" });
  });
});
