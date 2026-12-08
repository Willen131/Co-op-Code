import { describe, expect, it } from "vite-plus/test";

import {
  extractPlanPayload,
  formatPlanToolSummary,
  isBuiltinTodoToolName,
  isCoopTaskPlanToolName,
  isPlanManagementToolName,
  mergePlanInputPayloads,
  normalizeAcpPlanEntries,
  normalizePlanToolName,
} from "./planToolNormalizer.ts";

describe("planToolNormalizer", () => {
  it("normalizes prefixed and namespaced task_plan and todo tool names", () => {
    for (const name of [
      "task_plan",
      "mcp__coop-code__task_plan",
      "mcp_coop-code_task_plan",
      "Run mcp_coop-code_task_plan",
      "Call coop-code:task_plan",
      "Execute coop-code/task_plan",
      "Invoke coop-code.task_plan",
      "Running coop-code_task_plan",
    ]) {
      expect(normalizePlanToolName(name)).toBe("task_plan");
      expect(isCoopTaskPlanToolName(name)).toBe(true);
      expect(isPlanManagementToolName(name)).toBe(true);
    }

    for (const name of [
      "todowrite",
      "todo_write",
      "write_todos",
      "Run todowrite",
      "functions.write_todos",
    ]) {
      expect(normalizePlanToolName(name)).toBe("todowrite");
      expect(isBuiltinTodoToolName(name)).toBe(true);
      expect(isPlanManagementToolName(name)).toBe(true);
    }

    expect(normalizePlanToolName("read_file")).toBeNull();
    expect(normalizePlanToolName("my_task_plan")).toBeNull();
    expect(normalizePlanToolName("custom_todowrite")).toBeNull();
    expect(isPlanManagementToolName("Run bash")).toBe(false);
  });

  it("extracts task_plan payloads across object, JSON string, and ACP content blocks", () => {
    const fromAcpUpdate = extractPlanPayload({
      toolName: "Run mcp_coop-code_task_plan",
      rawInput: { mode: "merge" },
      input: JSON.stringify({
        steps: [
          { id: "1", title: "Inspect server", status: "completed" },
          { id: "2", title: "Fix waiting lock", status: "in_progress" },
        ],
      }),
    });
    expect(fromAcpUpdate).toEqual({
      tool: "task_plan",
      mode: "merge",
      explicitInProgress: 1,
      steps: [
        { id: "1", title: "Inspect server", status: "completed" },
        { id: "2", title: "Fix waiting lock", status: "in_progress" },
      ],
      toolSummary: "Fix waiting lock (1/2)",
    });

    const fromContentBlocks = extractPlanPayload({
      title: "Run mcp_coop-code_task_plan",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: JSON.stringify({
              toolSummary: "Updating build pipeline",
              steps: [{ id: "a", title: "Build", status: "running" }],
            }),
          },
        },
      ],
    });
    expect(fromContentBlocks?.toolSummary).toBe("Updating build pipeline");
    expect(fromContentBlocks?.steps).toEqual([{ id: "a", title: "Build", status: "in_progress" }]);
  });

  it("enforces allowlist and structural validation for built-in todo tools", () => {
    expect(
      extractPlanPayload({
        toolName: "write_todos",
        input: {
          todos: [
            { content: "Read code", status: "done" },
            { content: "Write tests", status: "in-progress" },
          ],
        },
      }),
    ).toEqual({
      tool: "todowrite",
      mode: "replace",
      explicitInProgress: 1,
      steps: [
        { id: "1", title: "Read code", status: "completed" },
        { id: "2", title: "Write tests", status: "in_progress" },
      ],
      toolSummary: "Write tests (1/2)",
    });

    // Rejects malformed / empty todo payload
    expect(extractPlanPayload({ toolName: "todowrite", input: { todos: [] } })).toBeNull();
    expect(extractPlanPayload({ toolName: "todowrite", input: { foo: "bar" } })).toBeNull();
    expect(
      extractPlanPayload({ toolName: "custom_tool", input: { todos: [{ content: "x" }] } }),
    ).toBeNull();
  });

  it("merges staged payloads and normalizes ACP plan entries", () => {
    const merged = mergePlanInputPayloads({ mode: "replace" }, '{"steps":[{"title":"A"}]}');
    expect(merged).toEqual({ mode: "replace", steps: [{ title: "A" }] });

    const acpSteps = normalizeAcpPlanEntries([
      { content: "Analyze logs", status: "completed", priority: "high" },
      { content: "Patch worker", status: "in_progress" },
    ]);
    expect(acpSteps).toEqual([
      { id: "1", title: "Analyze logs", status: "completed" },
      { id: "2", title: "Patch worker", status: "in_progress" },
    ]);
    expect(formatPlanToolSummary(acpSteps)).toBe("Patch worker (1/2)");
  });
});
