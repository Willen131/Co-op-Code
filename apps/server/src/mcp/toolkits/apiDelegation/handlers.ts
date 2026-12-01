import {
  ApiDelegationInput,
  ExpertDelegationEnvelope,
  OrchestratorMcpFailure,
} from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ExpertTurnBroker from "../../../textGeneration/ExpertTurnBroker.ts";
import * as TextGenerators from "../../../textGeneration/TextGenerators.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ApiDelegationToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(ApiDelegationToolkit, {
  api_delegate: McpToolAccess.actsAsCaller(
    Effect.fnUntraced(function* (input) {
      const caller = yield* McpInvocationContext.McpInvocationContext;
      if (
        input.routing !== undefined ||
        input.task !== undefined ||
        input.context_refs !== undefined ||
        input.governance !== undefined
      ) {
        if (input.routing?.session_mode === "retained" && !input.routing.delegate_session_id) {
          return yield* invalidInput(
            "Retained delegation requires routing.delegate_session_id from a previous structured result. If no ID was returned, start a fresh call with task.purpose and task.objective.",
          );
        }
        const envelope = yield* decodeEnvelope({ ...input, routing: input.routing ?? {} }).pipe(
          Effect.mapError(() =>
            invalidInput("Structured delegation requires task.purpose and task.objective."),
          ),
        );
        const broker = yield* ExpertTurnBroker.ExpertTurnBroker;
        return yield* broker.run(envelope, caller);
      }
      if (caller.thread?.subagent)
        return {
          status: "unavailable" as const,
          error: "An expert delegation cannot start from a delegated child.",
        };
      const legacy = yield* decodeLegacy(input).pipe(
        Effect.mapError(() =>
          invalidInput("Provide task.purpose and task.objective, or legacy purpose and prompt."),
        ),
      );
      const service = yield* TextGenerators.TextGenerators;
      const result = yield* service.delegate(legacy);
      return result.status === "ok"
        ? {
            ...result,
            nextStep:
              "Use the findings to continue the original task. This call has no retained session ID. If evidence is missing, start a fresh structured call with task.purpose, task.objective, and only the missing evidence and relevant official URLs.",
          }
        : result;
    }),
  ),
});

const decodeEnvelope = Schema.decodeUnknownEffect(ExpertDelegationEnvelope);
const decodeLegacy = Schema.decodeUnknownEffect(ApiDelegationInput);
const invalidInput = (message: string) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message,
  });
