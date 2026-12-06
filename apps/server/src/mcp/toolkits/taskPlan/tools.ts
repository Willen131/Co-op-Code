import { OrchestratorMcpFailure } from "@coop-code/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const TaskPlanStepStatus = Schema.Literals([
  "pending",
  "in_progress",
  "completed",
  "failed",
]);

export const TaskPlanStep = Schema.Struct({
  id: Schema.optional(Schema.String),
  title: Schema.String,
  status: TaskPlanStepStatus,
  detail: Schema.optional(Schema.String),
});

export const TaskPlanMode = Schema.Literals(["replace", "merge"]);

export const TaskPlanParameters = Schema.Struct({
  steps: Schema.Array(TaskPlanStep),
  mode: Schema.optional(TaskPlanMode),
});

export const TaskPlanTool = Tool.make("task_plan", {
  description:
    "Publish or update the current task plan steps for the user UI. Use mode 'replace' (default) for a full snapshot or 'merge' to update steps by id.",
  parameters: TaskPlanParameters,
  success: Schema.String,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const TaskPlanToolkit = Toolkit.make(TaskPlanTool);
