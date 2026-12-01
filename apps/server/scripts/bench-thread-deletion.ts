import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
} from "@coop-code/contracts";
import * as IdAllocator from "@coop-code/provider-core/server/IdAllocator";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { emptyProjection } from "../src/orchestration-v2/ProjectionStore.ts";
import { planThreadDeletion } from "../src/orchestration-v2/ThreadDeletion.ts";

const createdAt = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
const threadId = ThreadId.make("bench");
const providerInstanceId = ProviderInstanceId.make("codex");
const providerThreadId = ProviderThreadId.make("provider");
const modelSelection = { instanceId: providerInstanceId, model: "bench" };
function queue(count: number) {
  const base = emptyProjection({
    id: EventId.make("event:delete-plan-created"),
    type: "thread.created",
    threadId,
    occurredAt: createdAt,
    payload: {
      id: threadId,
      createdBy: "user",
      creationSource: "web",
      projectId: ProjectId.make("project:delete-plan"),
      title: "Delete the thread",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "feature",
      worktreePath: "/workspace/feature",
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt,
      updatedAt: createdAt,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  const runs = Array.from({ length: count }, (_, index): OrchestrationV2Run => ({
    id: RunId.make(`run:delete-plan:${index}`),
    threadId,
    ordinal: index + 1,
    providerInstanceId,
    modelSelection,
    providerThreadId,
    userMessageId: MessageId.make(`message:delete-plan:${index}`),
    rootNodeId: NodeId.make(`node:delete-plan:${index}`),
    activeAttemptId: RunAttemptId.make(`attempt:delete-plan:${index}`),
    status: "queued",
    queuePosition: index + 1,
    requestedAt: createdAt,
    startedAt: createdAt,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  }));
  return { ...base, runs };
}

await Effect.runPromise(
  Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    for (const count of [100, 1000, 3000]) {
      const projection = queue(count);
      const times: number[] = [];
      for (let i = 0; i < 8; i++) {
        const start = performance.now();
        const plan = yield* planThreadDeletion({
          command: { type: "thread.delete", threadId, commandId: CommandId.make("bench-delete") },
          projection,
          now: createdAt,
          attachmentIds: [],
          idAllocator,
        });
        const elapsed = performance.now() - start;
        if (plan.events.length !== count + 1) throw new Error("Unexpected cancellation count");
        if (i > 0) times.push(elapsed);
      }
      times.sort((a, b) => a - b);
      yield* Console.log({
        runs: count,
        medianMs: times[3],
        rssMiB: process.memoryUsage().rss / 1048576,
      });
    }
  }).pipe(Effect.provide(IdAllocator.layer)),
);
