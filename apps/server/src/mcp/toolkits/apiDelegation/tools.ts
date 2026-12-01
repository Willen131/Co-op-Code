import {
  ApiDelegationInput,
  ExpertDelegationEnvelope,
  ExpertDelegationResult,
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
    "Delegate a subtask to a configured expert API. Pass task with purpose and objective. Omit routing for a fresh call to the default expert. For research use task.official_urls or task.search_query. Workspace references require a profile that permits them. " +
    continueWithDelegationResult,
  parameters: Schema.Struct({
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
