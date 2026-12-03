import {
  CommandId,
  RuntimeRequestId,
  TurnItemId,
  type ApiDelegationProgress,
  type ExpertActivityPurpose,
  type RunId,
  type ThreadId,
} from "@coop-code/contracts";
import * as McpProviderSessions from "@coop-code/provider-core/server/McpProviderSessions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { expertError, type ExpertDelegationError } from "./expertErrors.ts";

type ActivityStatus = "running" | "completed" | "failed" | "cancelled";

export interface ExpertActivityLabel {
  readonly title: string;
  readonly expertTitle?: string;
  readonly expertPurpose?: ExpertActivityPurpose;
  readonly expertModel?: string;
}

export interface ExpertParentTurn {
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly mayRequestEdits: boolean;
  readonly cancelled: Effect.Effect<void>;
  readonly collectionState: Effect.Effect<"active" | "cancelled" | "unavailable">;
  readonly report: (
    event: ApiDelegationProgress,
    label: ExpertActivityLabel,
    status?: ActivityStatus,
  ) => Effect.Effect<void>;
  readonly approve: (
    path: string,
    preview: string,
    kind?: "context_approval" | "attachment_approval",
  ) => Effect.Effect<boolean, ExpertDelegationError>;
}

export class ExpertActivity extends Context.Service<
  ExpertActivity,
  {
    readonly open: (
      caller: McpInvocationScope,
      delegationId: string,
    ) => Effect.Effect<ExpertParentTurn, ExpertDelegationError>;
  }
>()("@coop-code/server/textGeneration/ExpertActivity") {}

const inactive = () => expertError("cancelled", "The parent turn is no longer active.");

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  const random = yield* SecureRandom.SecureRandom;

  const open = Effect.fn("ExpertActivity.open")(function* (
    caller: McpInvocationScope,
    delegationId: string,
  ) {
    const owner = caller.thread;
    if (owner?.subagent)
      return yield* expertError(
        "depth_limit",
        "An expert delegation cannot start from a delegated child.",
      );
    if (!owner || caller.client !== undefined || !caller.capabilities.has("orchestration"))
      return yield* expertError("capability_denied", "An authenticated Code turn is required.");

    const threadId = owner.threadId;
    // MCP credentials and projected provider sessions have separate IDs.
    const isCurrentCaller = sessions
      .read(threadId)
      .pipe(
        Effect.map(
          (session) =>
            session !== undefined &&
            session.environmentId === caller.environmentId &&
            session.providerSessionId === owner.providerSessionId &&
            session.providerInstanceId === owner.providerInstanceId,
        ),
      );
    if (!(yield* isCurrentCaller)) return yield* inactive();
    const cursor = yield* threads.getThreadEventSequence(threadId).pipe(Effect.mapError(inactive));
    const read = threads
      .getThreadRecords(threadId, ["runs", "providerThreads"], { latestRunLimit: 8 })
      .pipe(Effect.mapError(inactive));
    const records = yield* read;
    const run = ThreadManagement.latestActiveRun(records);
    const nodeId = run?.rootNodeId;
    if (
      !run ||
      !nodeId ||
      run.startedAt === null ||
      run.providerInstanceId !== owner.providerInstanceId ||
      !records.providerThreads.some(
        (thread) =>
          thread.id === run.providerThreadId &&
          thread.providerSessionId !== null &&
          thread.providerInstanceId === owner.providerInstanceId,
      )
    )
      return yield* inactive();
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(inactive));
    if (
      !shell ||
      shell.deletedAt !== null ||
      shell.archivedAt !== null ||
      shell.latestRunStopRequested
    )
      return yield* inactive();

    const progressId = TurnItemId.make(`expert-delegation:${delegationId}`);
    const collectionState = Effect.gen(function* () {
      if (!(yield* isCurrentCaller)) return "unavailable" as const;
      const current = yield* read;
      const latest = ThreadManagement.latestRun(current);
      if (
        latest?.id !== run.id ||
        latest.rootNodeId !== nodeId ||
        latest.providerInstanceId !== owner.providerInstanceId ||
        latest.providerThreadId !== run.providerThreadId ||
        !current.providerThreads.some(
          (thread) =>
            thread.id === latest.providerThreadId &&
            thread.providerInstanceId === owner.providerInstanceId &&
            thread.providerSessionId !== null,
        )
      )
        return "unavailable" as const;
      const currentShell = yield* threads.getThreadShell(threadId);
      if (
        !currentShell ||
        (currentShell.latestRunId !== null && currentShell.latestRunId !== run.id) ||
        (currentShell.activeRunId !== null && currentShell.activeRunId !== run.id)
      )
        return "unavailable" as const;
      if (ThreadManagement.isTerminalRunStatus(latest.status))
        return latest.status === "cancelled" || latest.status === "interrupted"
          ? ("cancelled" as const)
          : ("unavailable" as const);
      return currentShell.deletedAt !== null ||
        currentShell.archivedAt !== null ||
        currentShell.latestRunStopRequested
        ? ("cancelled" as const)
        : ("active" as const);
    }).pipe(Effect.orElseSucceed(() => "unavailable" as const));
    let revision = 0;
    const base = { threadId, runId: run.id, nodeId };
    const cancelled = orchestrator.streamStoredEventsFrom({ threadId, afterSequence: cursor }).pipe(
      Stream.map(({ event }) => event),
      Stream.filter(
        (event) =>
          event.type === "thread.deleted" ||
          event.type === "thread.archived" ||
          (event.type === "run.updated" &&
            event.payload.id === run.id &&
            (ThreadManagement.isTerminalRunStatus(event.payload.status) ||
              event.payload.rootNodeId !== nodeId)) ||
          (event.type === "turn-item.updated" &&
            event.payload.runId === run.id &&
            event.payload.type === "run_interrupt_request"),
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.ignore,
    );

    const report = Effect.fn("ExpertActivity.report")(function* (
      event: ApiDelegationProgress,
      label: ExpertActivityLabel,
      status: ActivityStatus = "running",
    ) {
      const commandId = CommandId.make(`expert-progress:${delegationId}:${++revision}`);
      yield* threads
        .dispatch({
          ...base,
          commandId,
          type: "expert_delegation.record",
          turnItemId:
            event.kind === "context_preview"
              ? TurnItemId.make(`expert-context:${delegationId}`)
              : progressId,
          payload: { ...event, ...label, status },
        })
        .pipe(Effect.ignore);
    });

    const approve = Effect.fn("ExpertActivity.approve")(function* (
      path: string,
      preview: string,
      kind?: "context_approval" | "attachment_approval",
    ) {
      const id = yield* random.randomBytes(16).pipe(
        Effect.orDie,
        Effect.map((bytes) => Buffer.from(bytes).toString("hex")),
      );
      const requestId = RuntimeRequestId.make(
        (kind === "attachment_approval" ? "expert-attachment:" : "expert-approval:") + id,
      );
      const turnItemId = TurnItemId.make(requestId);
      const afterSequence = yield* threads
        .getThreadEventSequence(threadId)
        .pipe(Effect.mapError(inactive));
      const close = threads
        .dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`${requestId}:cancel`),
          threadId,
          requestId,
          decision: "cancel",
        })
        .pipe(Effect.ignore);
      const approved = yield* Effect.gen(function* () {
        yield* threads
          .dispatch({
            ...base,
            type: "expert_delegation.record",
            commandId: CommandId.make(`${requestId}:open`),
            turnItemId,
            payload:
              kind === "context_approval"
                ? { kind, requestId, title: path, preview }
                : kind === "attachment_approval"
                  ? { kind, requestId, path, origin: preview }
                  : { kind: "file_approval", requestId, path, preview },
          })
          .pipe(
            Effect.mapError(() =>
              expertError("capability_denied", "The expert edit could not open an approval."),
            ),
          );
        return yield* orchestrator
          .streamStoredEventsFrom({ threadId, afterSequence, eventType: "runtime-request.updated" })
          .pipe(
            Stream.map(({ event }) => event),
            Stream.filter(
              (event) =>
                event.type === "runtime-request.updated" &&
                event.payload.id === requestId &&
                event.payload.status !== "pending",
            ),
            Stream.runHead,
            Effect.map(
              (answer) =>
                Option.isSome(answer) &&
                answer.value.type === "runtime-request.updated" &&
                answer.value.payload.decision === "accept",
            ),
            Effect.mapError(inactive),
          );
      }).pipe(Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : close)));
      if (!approved || !(yield* isCurrentCaller)) return false;
      const current = yield* read;
      const permission = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(inactive));
      return (
        !!permission &&
        permission.deletedAt === null &&
        permission.archivedAt === null &&
        !permission.latestRunStopRequested &&
        (kind !== undefined || permission.interactionMode !== "plan") &&
        current.runs.some(
          (item) =>
            item.id === run.id &&
            item.rootNodeId === nodeId &&
            !ThreadManagement.isTerminalRunStatus(item.status),
        )
      );
    });
    return {
      runId: run.id,
      threadId,
      mayRequestEdits: shell.interactionMode !== "plan",
      cancelled,
      collectionState,
      report,
      approve,
    };
  });
  return ExpertActivity.of({ open });
});

export const layer = Layer.effect(ExpertActivity, make);
