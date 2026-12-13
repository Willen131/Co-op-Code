import {
  type OrchestrationV2DomainEvent,
  OrchestratorMcpFailure,
  ProviderDriverKind,
} from "@coop-code/contracts";
import * as IdAllocator from "@coop-code/provider-core/server/IdAllocator";
import { extractPlanPayload } from "@coop-code/shared/planToolNormalizer";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import { resolveTodoPlanMergeBaseline } from "../../../orchestration-v2/planChannelNormalizer.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import {
  AUTHORITATIVE_TASK_PLAN_NATIVE_PREFIX,
  mergeTodoListSteps,
  withPlanStepDurations,
} from "../../../orchestration-v2/ProviderEventIngestor.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { type TaskPlanParameters, TaskPlanToolkit } from "./tools.ts";

const ACTIVE_RUN_STATUSES = new Set(["running", "starting", "queued"]);

const DEFAULT_TASK_PLAN_DRIVER = ProviderDriverKind.make("codex");

const publishTaskPlan = Effect.fn("TaskPlanHandlers.publishTaskPlan")(function* (
  params: typeof TaskPlanParameters.Type,
  deps: {
    readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
    readonly eventSink: EventSink.EventSinkV2["Service"];
    readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  },
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadCaller = scope.thread;
  if (threadCaller === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_credential_required",
      message: "task_plan requires an active thread context.",
    });
  }
  const threadId = threadCaller.threadId;
  const payload = extractPlanPayload({ toolName: "task_plan", input: params });
  if (payload === null) return "ok";

  const { projections, eventSink, idAllocator } = deps;
  const records = yield* projections
    .getThreadRecords(
      threadId,
      ["runs", "plans", "nodes", "providerThreads", "providerTurns", "turnItems"],
      { includeLatestRun: true },
    )
    .pipe(
      Effect.catchTags({
        ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
      }),
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({ code: "orchestration_error", message: String(error) }),
      ),
    );
  if (records === null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: `Thread ${threadId} was not found.`,
    });
  }

  const activeRun =
    records.runs.findLast((run) => ACTIVE_RUN_STATUSES.has(run.status)) ??
    records.runs.reduce<(typeof records.runs)[number] | undefined>(
      (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
      undefined,
    );
  const runId = activeRun?.id ?? null;
  const providerThread =
    (activeRun?.providerThreadId != null
      ? records.providerThreads.find((thread) => thread.id === activeRun.providerThreadId)
      : undefined) ?? records.providerThreads.at(-1);
  const providerThreadId = activeRun?.providerThreadId ?? providerThread?.id ?? null;
  const providerTurn = records.providerTurns.findLast((turn) =>
    activeRun === undefined
      ? true
      : turn.nodeId === activeRun.rootNodeId || turn.status === "running",
  );
  const providerTurnId = providerTurn?.id ?? null;
  const driver = providerThread?.driver;
  const allocationDriver = driver ?? DEFAULT_TASK_PLAN_DRIVER;

  const todoItemsByPlanId = new Map(
    records.turnItems.flatMap((item) => (item.type === "todo_list" ? [[item.planId, item]] : [])),
  );
  const { currentRunPlan: existingPlan, baselinePlan } = resolveTodoPlanMergeBaseline({
    mode: payload.mode,
    plans: records.plans,
    runs: records.runs,
    currentRunId: runId,
    isAuthoritativePlanId: (planId) =>
      todoItemsByPlanId
        .get(planId)
        ?.nativeItemRef?.nativeId?.startsWith(AUTHORITATIVE_TASK_PLAN_NATIVE_PREFIX) === true,
  });
  const existingTodoItem =
    existingPlan === undefined ? undefined : todoItemsByPlanId.get(existingPlan.id);

  const explicitStepIndices = new Set<number>();
  let parsedStepIndex = 0;
  for (const step of params.steps) {
    if (step.title.trim().length === 0) continue;
    if (step.id !== undefined && step.id.trim().length > 0) {
      explicitStepIndices.add(parsedStepIndex);
    }
    parsedStepIndex++;
  }
  const nextSteps = mergeTodoListSteps(baselinePlan?.steps, payload, explicitStepIndices);
  const completed = nextSteps.length > 0 && nextSteps.every((step) => step.status === "completed");
  const now = yield* DateTime.now;
  const nativeItemId = `${AUTHORITATIVE_TASK_PLAN_NATIVE_PREFIX}${runId ?? threadId}`;
  const mapInternal = Effect.mapError(
    (error: unknown) =>
      new OrchestratorMcpFailure({ code: "orchestration_error", message: String(error) }),
  );
  const planId =
    existingPlan?.id ??
    (yield* idAllocator.allocate
      .plan({ threadId, ...(runId === null ? {} : { runId }), driver: allocationDriver })
      .pipe(mapInternal));
  const nodeId =
    existingPlan?.nodeId ??
    idAllocator.derive.nodeFromProviderItem({ driver: allocationDriver, nativeItemId });
  const turnItemId =
    existingTodoItem?.id ??
    idAllocator.derive.turnItemFromProviderItem({ driver: allocationDriver, nativeItemId });
  const rootNodeId = activeRun?.rootNodeId ?? nodeId;
  const startedAt = existingTodoItem?.startedAt ?? now;
  const ordinal =
    existingTodoItem?.ordinal ??
    records.turnItems.reduce(
      (max, item) => (item.runId === runId ? Math.max(max, item.ordinal) : max),
      0,
    ) + 1;
  const nativeItemRef = {
    driver: allocationDriver,
    nativeId: nativeItemId,
    strength: "weak" as const,
  };
  const nextExplanation = payload.explanation ?? baselinePlan?.explanation;
  const plan = withPlanStepDurations(
    {
      id: planId,
      threadId,
      runId,
      nodeId,
      kind: "todo_list",
      status: completed ? "completed" : "active",
      steps: nextSteps,
      ...(nextExplanation === undefined ? {} : { explanation: nextExplanation }),
    },
    baselinePlan,
    now,
  );
  const eventBase = {
    threadId,
    ...(runId === null ? {} : { runId }),
    nodeId,
    ...(driver === undefined ? {} : { driver }),
    providerInstanceId: threadCaller.providerInstanceId,
    occurredAt: now,
  };
  const allocateEventId = () => idAllocator.allocate.event({ threadId }).pipe(mapInternal);
  const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
    {
      ...eventBase,
      id: yield* allocateEventId(),
      type: "node.updated",
      payload: {
        id: nodeId,
        threadId,
        runId,
        parentNodeId: rootNodeId === nodeId ? null : rootNodeId,
        rootNodeId,
        kind: "todo_list",
        status: completed ? "completed" : "running",
        countsForRun: false,
        providerThreadId,
        providerTurnId,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt: completed ? now : null,
      },
    },
    { ...eventBase, id: yield* allocateEventId(), type: "plan.updated", payload: plan },
    {
      ...eventBase,
      id: yield* allocateEventId(),
      type: "turn-item.updated",
      payload: {
        id: turnItemId,
        threadId,
        runId,
        nodeId,
        providerThreadId,
        providerTurnId,
        nativeItemRef,
        parentItemId: null,
        ordinal,
        type: "todo_list",
        status: completed ? "completed" : "running",
        title: null,
        planId,
        steps: plan.steps,
        ...(plan.explanation === undefined ? {} : { explanation: plan.explanation }),
        startedAt,
        completedAt: completed ? now : null,
        updatedAt: now,
      },
    },
  ];
  yield* eventSink.write({ events }).pipe(mapInternal);
  return "ok";
});

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const deps = { projections, eventSink, idAllocator };
  return {
    task_plan: McpToolAccess.readsAsCaller((params) => publishTaskPlan(params, deps)),
  } satisfies McpToolAccess.Handlers<typeof TaskPlanToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(TaskPlanToolkit, make);
