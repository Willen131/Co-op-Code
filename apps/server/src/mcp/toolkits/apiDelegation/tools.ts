import {
  ApiDelegationInput,
  ExpertDelegationEnvelope,
  ExpertDelegationResult,
  ExpertRunSnapshot,
  ExpertRunQuery,
  ExpertRunUnchanged,
  OrchestratorMcpFailure,
} from "@coop-code/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ExpertTurnBroker from "../../../textGeneration/ExpertTurnBroker.ts";
import * as TextGenerators from "../../../textGeneration/TextGenerators.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { continueWithDelegationResult } from "./instructions.ts";

const ApiDelegateTool = Tool.make("api_delegate", {
  description:
    "Delegate a subtask to a configured expert API. Pass task.objective; fresh calls also require task.purpose. Omit routing for a fresh call to the default expert. For research use task.official_urls or task.search_query. Workspace references require an opted-in profile. Use background only for independent work. Query status_query alone with delegate_run_id, wait_ms (0-60000), and after_revision to wait for a change. " +
    continueWithDelegationResult,
  parameters: Schema.Struct({
    background: Schema.optionalKey(Schema.Boolean),
    status_query: Schema.optionalKey(ExpertRunQuery),
    purpose: Schema.optionalKey(ApiDelegationInput.fields.purpose),
    prompt: Schema.optionalKey(ApiDelegationInput.fields.prompt),
    searchQuery: ApiDelegationInput.fields.searchQuery,
    officialUrls: ApiDelegationInput.fields.officialUrls,
    routing: Schema.optionalKey(ExpertDelegationEnvelope.fields.routing),
    task: Schema.optionalKey(ExpertDelegationEnvelope.fields.task),
    context_refs: ExpertDelegationEnvelope.fields.context_refs,
    governance: ExpertDelegationEnvelope.fields.governance,
  }),
  success: Schema.Union([
    ExpertRunSnapshot,
    ExpertRunUnchanged,
    ExpertDelegationResult,
    Schema.Struct({
      status: Schema.Literal("ok"),
      answerMarkdown: Schema.String,
      sources: Schema.Array(Schema.Struct({ title: Schema.String, url: Schema.String })),
      nextStep: Schema.String,
    }),
    Schema.Struct({
      status: Schema.Literals(["blocked_secret", "unavailable"]),
      error: Schema.String,
    }),
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    ExpertTurnBroker.ExpertTurnBroker,
    TextGenerators.TextGenerators,
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ApiDelegationToolkit = Toolkit.make(ApiDelegateTool);
