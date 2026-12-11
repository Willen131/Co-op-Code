import { hasReadOnlyThreadTag, OrchestratorMcpFailure } from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpTieredGateway from "../../McpTieredGateway.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OutputDietService from "../../OutputDietService.ts";
import { loadCaller, unavailable } from "../../threadAccess.ts";
import { resolveLockedWorkspaceCwd, runWorkspaceCommand } from "./execProcess.ts";
import { TokenDietExecToolkit, TokenDietReadOnlyToolkit } from "./tools.ts";

export const layerReadOnly = McpToolAccess.toLayer(
  TokenDietReadOnlyToolkit,
  Effect.gen(function* () {
    const diet = yield* OutputDietService.OutputDietService;
    return {
      coop_expand_ref: McpToolAccess.readsAsCaller((params) =>
        McpInvocationContext.McpInvocationContext.pipe(
          Effect.flatMap((scope) => diet.expandRef(scope, params)),
        ),
      ),
    };
  }),
);

export const layerExec = McpToolAccess.toLayer(
  TokenDietExecToolkit,
  Effect.gen(function* () {
    const diet = yield* OutputDietService.OutputDietService;
    const projects = yield* ProjectService.ProjectService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    return {
      coop_smart_exec: McpToolAccess.actsAsCaller((params) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          if (McpTieredGateway.isReadOnlyLeafScope(scope)) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "coop_smart_exec is forbidden in read-only leaf sessions.",
            });
          }
          const caller = yield* loadCaller();
          if (caller.caller === undefined || scope.thread === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "thread_credential_required",
              message: "coop_smart_exec requires an active thread credential.",
            });
          }
          if (
            caller.limits.interactionMode === "plan" ||
            hasReadOnlyThreadTag(caller.caller.tags) ||
            caller.limits.runtimeMode === "approval-required" ||
            caller.limits.runtimeMode === "auto-accept-edits"
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "runtime_mode_escalation_denied",
              message: `coop_smart_exec is not permitted in ${caller.limits.runtimeMode}/${caller.limits.interactionMode} or read-only mode.`,
            });
          }
          const projectOpt = yield* projects
            .getById(caller.caller.projectId)
            .pipe(Effect.mapError(unavailable));
          const workspaceRoot =
            caller.caller.worktreePath ??
            (Option.isSome(projectOpt) ? projectOpt.value.workspaceRoot : undefined);
          if (!workspaceRoot || workspaceRoot.trim().length === 0) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Current thread has no workspace directory to execute commands in.",
            });
          }
          const cwd = yield* resolveLockedWorkspaceCwd(workspaceRoot, params.cwd);
          const result = yield* runWorkspaceCommand({
            command: params.command,
            cwd,
            timeoutMs: params.timeoutMs,
          });
          const folded = yield* diet.storeAndFold({
            threadId: scope.thread.threadId,
            text: result.rawOutput,
            toolName: "coop_smart_exec",
            command: params.command,
            exitCode: result.exitCode,
            workspaceRoot,
          });
          return {
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            durationMs: result.durationMs,
            output: folded.text,
            ...(folded.refId === undefined ? {} : { refId: folded.refId }),
            savedChars: folded.savedChars,
            estimatedTokensSaved: folded.estimatedTokensSaved,
          };
        }).pipe(Effect.provideService(ThreadManagementService.ThreadManagementService, threads)),
      ),
    };
  }),
);
