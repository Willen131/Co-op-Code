import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@coop-code/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
  Layer.provide(Sqlite.layerMemory),
);

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.commitCommand({
      commandType: "thread.delete",
      commandId: CommandId.make("delete-source"),
      threadId: sourceId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const events = yield* EventStore.EventStoreV2;
    assert.equal(yield* events.latestApplicationSequence, 2);
    assert.equal((yield* projections.getShellSnapshot()).snapshotSequence, 2);
    assert.equal(yield* events.latestSequence({ threadId: sourceId }), 0);
    assert.instanceOf(
      yield* projections.getThread(sourceId).pipe(Effect.flip),
      ProjectionStore.ProjectionStoreThreadNotFoundError,
    );
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

const makeThreadFixture = (
  id: ThreadId,
  now: DateTime.Utc,
  title: string,
): OrchestrationV2AppThread => {
  const providerInstanceId = ProviderInstanceId.make("codex");
  return {
    id,
    projectId: ProjectId.make("project"),
    title,
    createdBy: "user",
    creationSource: "web",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
  };
};

it.effect("routes sharded thread streams with ref-counted cleanup and combined filters", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadA = ThreadId.make("shard-thread-a");
    const threadB = ThreadId.make("shard-thread-b");
    const baseA = makeThreadFixture(threadA, now, "A0");
    const baseB = makeThreadFixture(threadB, now, "B0");

    yield* sink.write({
      events: [
        {
          id: EventId.make("e1"),
          type: "thread.created",
          threadId: threadA,
          occurredAt: now,
          payload: baseA,
        },
        {
          id: EventId.make("e2"),
          type: "thread.created",
          threadId: threadB,
          occurredAt: now,
          payload: baseB,
        },
      ],
    });

    const scopeA1 = yield* Scope.make();
    const scopeA2 = yield* Scope.make();
    const scopeB = yield* Scope.make();
    const scopeCombined = yield* Scope.make();
    const pullA1 = yield* Stream.toPull(sink.stream({ threadId: threadA })).pipe(
      Scope.provide(scopeA1),
    );
    const pullA2 = yield* Stream.toPull(sink.stream({ threadId: threadA })).pipe(
      Scope.provide(scopeA2),
    );
    const pullB = yield* Stream.toPull(sink.stream({ threadId: threadB, bounded: true })).pipe(
      Scope.provide(scopeB),
    );
    const pullCombined = yield* Stream.toPull(
      sink.stream({ threadId: threadA, eventType: "thread.metadata-updated" }),
    ).pipe(Scope.provide(scopeCombined));

    assert.deepEqual(
      (yield* pullA1).map((e) => e.event.id),
      [EventId.make("e1")],
    );
    assert.deepEqual(
      (yield* pullA2).map((e) => e.event.id),
      [EventId.make("e1")],
    );
    assert.deepEqual(
      (yield* pullB).map((e) => e.event.id),
      [EventId.make("e2")],
    );

    // Multi-thread batch routes to each thread shard and combined threadId+eventType stream.
    yield* sink.write({
      events: [
        {
          id: EventId.make("e3"),
          type: "thread.metadata-updated",
          threadId: threadA,
          occurredAt: now,
          payload: { ...baseA, title: "A1" },
        },
        {
          id: EventId.make("e4"),
          type: "thread.metadata-updated",
          threadId: threadB,
          occurredAt: now,
          payload: { ...baseB, title: "B1" },
        },
      ],
    });
    assert.deepEqual(
      (yield* pullA1).map((e) => e.event.id),
      [EventId.make("e3")],
    );
    assert.deepEqual(
      (yield* pullA2).map((e) => e.event.id),
      [EventId.make("e3")],
    );
    assert.deepEqual(
      (yield* pullB).map((e) => e.event.id),
      [EventId.make("e4")],
    );
    assert.deepEqual(
      (yield* pullCombined).map((e) => e.event.id),
      [EventId.make("e3")],
    );

    // Closing one subscriber preserves the shard for the remaining subscriber.
    yield* Scope.close(scopeA1, Exit.void);
    yield* sink.write({
      events: [
        {
          id: EventId.make("e5"),
          type: "thread.metadata-updated",
          threadId: threadA,
          occurredAt: now,
          payload: { ...baseA, title: "A2" },
        },
      ],
    });
    assert.deepEqual(
      (yield* pullA2).map((e) => e.event.id),
      [EventId.make("e5")],
    );
    assert.deepEqual(
      (yield* pullCombined).map((e) => e.event.id),
      [EventId.make("e5")],
    );

    // Closing the last subscriber cleans up the shard; a subsequent subscriber re-creates it.
    yield* Scope.close(scopeA2, Exit.void);
    yield* sink.write({
      events: [
        {
          id: EventId.make("e6"),
          type: "thread.metadata-updated",
          threadId: threadA,
          occurredAt: now,
          payload: { ...baseA, title: "A3" },
        },
      ],
    });
    const scopeA3 = yield* Scope.make();
    const pullA3 = yield* Stream.toPull(sink.stream({ threadId: threadA, afterSequence: 5 })).pipe(
      Scope.provide(scopeA3),
    );
    assert.deepEqual(
      (yield* pullA3).map((e) => e.event.id),
      [EventId.make("e6")],
    );
    yield* sink.write({
      events: [
        {
          id: EventId.make("e7"),
          type: "thread.metadata-updated",
          threadId: threadB,
          occurredAt: now,
          payload: { ...baseB, title: "B2" },
        },
        {
          id: EventId.make("e8"),
          type: "thread.metadata-updated",
          threadId: threadA,
          occurredAt: now,
          payload: { ...baseA, title: "A4" },
        },
      ],
    });
    assert.deepEqual(
      (yield* pullA3).map((e) => e.event.id),
      [EventId.make("e8")],
    );
    assert.deepEqual(
      (yield* pullCombined).map((e) => e.event.id),
      [EventId.make("e6"), EventId.make("e8")],
    );

    yield* Scope.close(scopeA3, Exit.void);
    yield* Scope.close(scopeB, Exit.void);
    yield* Scope.close(scopeCombined, Exit.void);
  }).pipe(Effect.provide(layer)),
);
