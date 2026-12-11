import { OrchestratorMcpFailure } from "@coop-code/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const CoopExpandRefParameters = Schema.Struct({
  refId: Schema.String.annotate({
    description: "Folded output handle (e.g. ref_9a2f or #ref_9a2f).",
  }),
  startLine: Schema.optional(Schema.Int),
  endLine: Schema.optional(Schema.Int),
  grep: Schema.optional(Schema.String),
});

export const CoopExpandRefResult = Schema.Struct({
  refId: Schema.String,
  totalLines: Schema.Int,
  startLine: Schema.Int,
  endLine: Schema.Int,
  matchedLines: Schema.optional(Schema.Int),
  truncated: Schema.Boolean,
  text: Schema.String,
});

const CoopExpandRefTool = Tool.make("coop_expand_ref", {
  description: "Inspect lines or grep matches from a folded #ref output.",
  parameters: CoopExpandRefParameters,
  success: CoopExpandRefResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const CoopSmartExecParameters = Schema.Struct({
  command: Schema.String.annotate({ description: "Shell command to run in workspace." }),
  cwd: Schema.optional(
    Schema.String.annotate({ description: "Relative subdirectory inside workspace." }),
  ),
  timeoutMs: Schema.optional(Schema.Int),
});

export const CoopSmartExecResult = Schema.Struct({
  exitCode: Schema.Int,
  timedOut: Schema.Boolean,
  durationMs: Schema.Int,
  output: Schema.String,
  refId: Schema.optional(Schema.String),
  savedChars: Schema.Int,
  estimatedTokensSaved: Schema.Int,
});

const CoopSmartExecTool = Tool.make("coop_smart_exec", {
  description: "Run build/test/lint in workspace with folded output and #ref handle.",
  parameters: CoopSmartExecParameters,
  success: CoopSmartExecResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const TokenDietReadOnlyToolkit = Toolkit.make(CoopExpandRefTool);
export const TokenDietExecToolkit = Toolkit.make(CoopSmartExecTool);
