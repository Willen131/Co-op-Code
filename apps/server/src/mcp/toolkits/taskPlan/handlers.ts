import * as Effect from "effect/Effect";

import * as McpToolAccess from "../../McpToolAccess.ts";
import { TaskPlanToolkit } from "./tools.ts";

const handleTaskPlan = Effect.fn("TaskPlanHandlers.task_plan")(function* () {
  return yield* Effect.succeed("ok");
});

export const layer = McpToolAccess.toLayer(TaskPlanToolkit, {
  task_plan: McpToolAccess.readsAsCaller(() => handleTaskPlan()),
});
