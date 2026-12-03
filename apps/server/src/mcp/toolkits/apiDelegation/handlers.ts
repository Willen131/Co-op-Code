import {
  ApiDelegationInput,
  ExpertDelegationEnvelope,
  OrchestratorMcpFailure,
} from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ExpertTurnBroker from "../../../textGeneration/ExpertTurnBroker.ts";
import { expertRecoveryHint } from "../../../textGeneration/expertHandoff.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ApiDelegationToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(ApiDelegationToolkit, {
  api_delegate: McpToolAccess.actsAsCaller(
    Effect.fnUntraced(function* (input) {
      const caller = yield* McpInvocationContext.McpInvocationContext;
      if (input.status_query) {
        if (Object.keys(input).some((key) => key !== "status_query"))
          return yield* invalidInput(
            "Pass status_query alone to inspect an existing background delegation.",
          );
        const broker = yield* ExpertTurnBroker.ExpertTurnBroker;
        return yield* broker
          .status(input.status_query, caller)
          .pipe(
            Effect.mapError((error) =>
              invalidInput(`${error.code}: ${error.detail} ${expertRecoveryHint[error.code]}`),
            ),
          );
      }
      if (
        input.background !== undefined ||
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
            invalidInput(
              "Provide a valid task.objective and routing. Include task.purpose for a fresh delegation.",
            ),
          ),
        );
        if (!envelope.routing.delegate_session_id && !envelope.task.purpose)
          return yield* invalidInput(
            "A fresh delegation requires task.purpose and task.objective.",
          );
        const broker = yield* ExpertTurnBroker.ExpertTurnBroker;
        if (input.background)
          return yield* broker
            .start(envelope, caller)
            .pipe(
              Effect.mapError((error) =>
                invalidInput(`${error.code}: ${error.detail} ${expertRecoveryHint[error.code]}`),
              ),
            );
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
      const broker = yield* ExpertTurnBroker.ExpertTurnBroker;
      const result = yield* broker.runLegacy(legacy, caller);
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
