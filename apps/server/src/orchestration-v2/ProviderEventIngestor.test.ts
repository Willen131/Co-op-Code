import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  formatDelegatedAttachmentIdThreadTag,
  MessageId,
  GitCommandError,
  type ModelSelection,
  NodeId,
  PlanId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  THREAD_TAG_READ_ONLY,
  TurnItemId,
} from "@coop-code/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import { toolOutputImages } from "@coop-code/shared/toolOutput";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@coop-code/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ContextWindowCalibration from "../provider/ContextWindowCalibration.ts";
import { UsageLimitResetFallback } from "../usage/UsageLimitSources.ts";
import * as ProviderAdapter from "@coop-code/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@coop-code/provider-core/server/driver";
import type { ServerProvider } from "@coop-code/contracts";
import { makeProviderFailure } from "@coop-code/provider-core/server/failure";
import {
  makeProviderEventRoutingState,
  type ProviderEventRouteIdentity,
  routeProviderEvent,
  selectInheritedBackgroundTurnItems,
} from "./RunExecutionService.ts";

const layerTestDatabase = SqlitePersistence.layerMemory;
const layerTestStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(layerTestDatabase),
);

const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingestor-git-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerEmptyInstances = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
  getInstance: () => Effect.undefined,
});
const makeLayerTest = <E>(
  ingestorEventSink: Layer.Layer<EventSink.EventSinkV2, E>,
  instances = layerEmptyInstances,
) =>
  Layer.mergeAll(
    instances,
    ContextWindowCalibration.layerMemory,
    layerTestDatabase,
    layerTestStores,
    layerTestEventSink,
    IdAllocator.layer,
    ThreadCommandExecutor.layer,
    layerGit,
    ProviderEventIngestor.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          instances,
          ContextWindowCalibration.layerMemory,
          layerTestStores,
          ingestorEventSink,
          IdAllocator.layer,
          ThreadCommandExecutor.layer,
          layerGit,
        ),
      ),
    ),
  );
const layerTest = makeLayerTest(layerTestEventSink);

// EventSink reports a lock that outlasted busy_timeout at BEGIN IMMEDIATE this way.
const lockTimeout = new EventSink.EventSinkWriteError({
  eventCount: 1,
  cause: new SqlError.SqlError({ reason: new SqlError.LockTimeoutError({ cause: null }) }),
});
const constraintFailure = new EventSink.EventSinkWriteError({
  eventCount: 1,
  cause: new SqlError.SqlError({ reason: new SqlError.ConstraintError({ cause: null }) }),
});

/** The ingestor's next sink writes of `events` fail with `errors`, in order; the rest go through. */
const layerFailingWrites = (
  errors: ReadonlyArray<EventSink.EventSinkWriteError>,
  matches: (events: ReadonlyArray<OrchestrationV2DomainEvent>) => boolean = () => true,
) =>
  makeLayerTest(
    Layer.effect(
      EventSink.EventSinkV2,
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const pending = [...errors];
        const failNext = <A, R>(
          events: ReadonlyArray<OrchestrationV2DomainEvent>,
          write: Effect.Effect<A, EventSink.EventSinkV2Error, R>,
        ) => Effect.suspend(() => (matches(events) ? (pending.shift() ?? write) : write));
        return EventSink.EventSinkV2.of({
          ...eventSink,
          write: (input) => failNext(input.events, eventSink.write(input)),
          writeIfRunCurrent: (input) => failNext(input.events, eventSink.writeIfRunCurrent(input)),
          writeIfProviderThreadOwner: (input) =>
            failNext(input.events, eventSink.writeIfProviderThreadOwner(input)),
        });
      }),
    ).pipe(Layer.provide(layerTestEventSink)),
  );

const makeSharedWorktree = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "ingestor-worktree-" });
  const repo = `${directory}/repo`;
  const worktreePath = `${directory}/shared`;
  yield* fs.makeDirectory(repo);
  const command = (cwd: string, args: string[]) =>
    git.execute({ operation: "ingestor-test", cwd, args });
  yield* command(repo, ["init", "-b", "main"]);
  yield* command(repo, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  ]);
  yield* command(repo, ["worktree", "add", "-b", "coop/abcd1234", worktreePath]);
  return { repo, worktreePath, command };
});
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const isProviderEvent = Schema.is(ProviderAdapter.ProviderAdapterV2Event);

function threadCreatedEvent(
  now: DateTime.Utc,
): Effect.Effect<
  OrchestrationV2DomainEvent,
  IdAllocator.IdAllocatorV2Error,
  IdAllocator.IdAllocatorV2
> {
  return Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const projectId = yield* idAllocator.allocate.project({
      fixtureName: "provider-event-ingestor",
    });
    const threadId = yield* idAllocator.allocate.thread({
      fixtureName: "provider-event-ingestor",
      projectId,
    });
    const providerThreadId = idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "native-thread",
    });
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId,
      title: "Provider event ingestor",
      providerInstanceId: modelSelection.instanceId,
      modelSelection: modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      branchPullRequest: null,
      activeOrderKey: null,
      activeProviderThreadId: providerThreadId,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };

    return {
      id: yield* idAllocator.allocate.event({ threadId }),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: thread,
    };
  });
}

const layer = it.layer(layerTest);

it.effect("takes a hub's reset for an unreset usage_limit, then refreshes the snapshot", () =>
  Effect.gen(function* () {
    const refreshed = yield* Deferred.make<void>();
    const adapter = yield* ProviderAdapter.ProviderAdapterV2.pipe(
      Effect.provide(
        Layer.mock(ProviderAdapter.ProviderAdapterV2)({
          instanceId: ProviderInstanceId.make("cursor-work"),
          driver: ProviderDriverKind.make("cursor"),
        }),
      ),
    );
    const instance: ProviderInstance = {
      instanceId: ProviderInstanceId.make("cursor-work"),
      driverKind: ProviderDriverKind.make("cursor"),
      continuationIdentity: {
        driverKind: ProviderDriverKind.make("cursor"),
        continuationKey: "work",
      },
      enabled: true,
      displayName: undefined,
      orchestrationAdapter: adapter,
      textGeneration: {
        generateBranchName: () => Effect.die("unused"),
        generateCommitMessage: () => Effect.die("unused"),
        generatePrContent: () => Effect.die("unused"),
        generateThreadTitle: () => Effect.die("unused"),
        generateReviewGuide: () => Effect.die("unused"),
        generateTranscriptionPostProcessing: () => Effect.die("unused"),
      },
      snapshot: {
        refreshUsage: Deferred.succeed(refreshed, undefined).pipe(Effect.asVoid),
        getSnapshot: Effect.succeed({
          auth: { status: "authenticated", endpoint: "http://hub.test:8317" },
        } as ServerProvider),
        refresh: Effect.die("unused"),
        resolveMaintenance: () => Effect.die("unused"),
        applyUsageLimits: () => Effect.die("unused"),
        streamChanges: Stream.empty,
      },
    };
    const lookups: ProviderInstanceId[] = [];
    const hubLookups: Array<[string, string, string | null]> = [];
    const instances = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      getInstance: (id) =>
        Effect.sync(() => {
          lookups.push(id);
          return id === instance.instanceId ? instance : undefined;
        }),
    });
    yield* Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      yield* eventSink.write({ events: [threadEvent] });
      const input = {
        providerSessionId: yield* idAllocator.allocate.providerSession({
          providerInstanceId: instance.instanceId,
          threadId: threadEvent.threadId,
        }),
        providerInstanceId: instance.instanceId,
        threadId: threadEvent.threadId,
      };
      for (const failureClass of ["validation_error", "usage_limit"] as const) {
        const stored = yield* ingestor.ingestNormalized({
          ...input,
          event: {
            type: "turn.terminal",
            driver: instance.driverKind,
            providerThreadId: idAllocator.derive.providerThread({
              driver: instance.driverKind,
              nativeThreadId: "limited",
            }),
            providerTurnId: idAllocator.derive.providerTurn({
              driver: instance.driverKind,
              nativeTurnId: failureClass,
            }),
            runOrdinal: 1,
            failureItemOrdinal: 1,
            status: "failed",
            failure: makeProviderFailure({
              class: failureClass,
              message: "Provider rejected turn.",
            }),
            threadDisposition: "reusable",
          },
        });
        assert.equal(stored.length, 1);
        if (failureClass === "validation_error") assert.deepEqual(lookups, []);
        else {
          const event = stored[0]?.event;
          assert.equal(
            event?.type === "turn-item.updated" && event.payload.type === "error"
              ? event.payload.failure.resetAt
              : undefined,
            "2026-11-13T18:00:00.000Z",
          );
        }
      }
      assert.deepEqual(lookups, [instance.instanceId, instance.instanceId]);
      assert.deepEqual(hubLookups, [["cursor", "http://hub.test:8317", "gpt-5.4"]]);
      yield* Deferred.await(refreshed);
    }).pipe(
      Effect.provide(makeLayerTest(layerTestEventSink, instances)),
      Effect.provideService(UsageLimitResetFallback, {
        resetAt: (driver, endpoint, model) =>
          Effect.sync(() => {
            hubLookups.push([driver, endpoint, model]);
            return "2026-11-13T18:00:00.000Z";
          }),
      }),
    );
  }),
);

it.effect("retains only observed execution windows when a checklist is overwritten", () =>
  Effect.gen(function* () {
    const started = yield* DateTime.now;
    const sink = yield* EventSink.EventSinkV2;
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const allocator = yield* IdAllocator.IdAllocatorV2;
    const thread = yield* threadCreatedEvent(started);
    yield* sink.write({ events: [thread] });
    const threadId = thread.threadId;
    const providerInstanceId = ProviderInstanceId.make("codex");
    const providerSessionId = yield* allocator.allocate.providerSession({
      providerInstanceId,
      threadId,
    });
    const id = PlanId.make("checklist");
    for (const status of ["running", "completed", "completed"] as const) {
      yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId,
        threadId,
        event: {
          type: "plan.updated",
          driver: CODEX_DRIVER,
          observedAt: DateTime.subtract(yield* DateTime.now, { seconds: 5 }),
          plan: {
            kind: "todo_list",
            status: "active",
            threadId,
            id,
            nodeId: NodeId.make("root"),
            runId: null,
            steps: [
              { id: "seen", text: "Verify patch", status },
              {
                id: "unseen",
                text: "Read notes",
                status: status === "completed" ? "completed" : "pending",
              },
            ],
          },
        },
      });
      yield* TestClock.adjust(1000);
    }
    const plan = yield* projections.getPlan(threadId, id);
    assert.equal(plan?.kind, "todo_list");
    if (plan?.kind === "todo_list") {
      assert.equal(
        plan.steps[0]?.durationAnchorAt,
        DateTime.formatIso(DateTime.subtract(started, { seconds: 5 })),
      );
      assert.equal(plan.steps[0]?.durationMs, 1000);
      assert.isUndefined(plan.steps[1]?.durationAnchorAt);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "reports invalid provider questions as typed errors and still ingests valid questions",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      const threadId = threadEvent.threadId;
      yield* eventSink.write({ events: [threadEvent] });
      const providerInstanceId = ProviderInstanceId.make("pi");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId,
        threadId,
      });
      const question = { id: "input", header: "Enter a value", question: "", options: [] };
      const item = {
        id: TurnItemId.make(`${threadId}:question`),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "waiting",
        title: "Enter a value",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_input_request",
        requestId: RuntimeRequestId.make(`${threadId}:question`),
        questions: [question],
      } satisfies OrchestrationV2TurnItem;
      const event = {
        type: "turn_item.updated",
        driver: ProviderDriverKind.make("pi"),
        turnItem: item,
      } satisfies ProviderAdapter.ProviderAdapterV2Event;
      const input = { providerSessionId, providerInstanceId, threadId, event };

      assert.isFalse(isProviderEvent(event));
      const error = yield* ingestor.ingestNormalized(input).pipe(Effect.flip);
      assert.instanceOf(error, ProviderEventIngestor.ProviderEventNormalizeError);
      assert.equal(
        error.message,
        `Failed to normalize provider event turn_item.updated for thread ${threadId}.`,
      );
      assert.instanceOf(error.cause, Schema.SchemaError);
      assert.equal(yield* eventStore.latestSequence({ threadId }), 1);
      assert.isEmpty((yield* projectionStore.getThreadProjection(threadId)).turnItems);

      const validEvent = {
        ...event,
        turnItem: { ...item, questions: [{ ...question, question: "Enter a value" }] },
      };
      assert.isTrue(isProviderEvent(validEvent));
      const stored = yield* ingestor.ingestNormalized({ ...input, event: validEvent });
      assert.lengthOf(stored, 1);
      assert.equal(stored[0]?.event.type, "turn-item.updated");
      assert.deepEqual((yield* projectionStore.getThreadProjection(threadId)).turnItems, [
        validEvent.turnItem,
      ]);
    }).pipe(Effect.provide(layerTest)),
);

layer("ProviderEventIngestorV2", (it) => {
  it.effect("normalizes provider events through the real event log and projection store", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
      });
      const providerThread: OrchestrationV2ProviderThread = {
        id: idAllocator.derive.providerThread({
          driver: CODEX_DRIVER,
          nativeThreadId: "native-thread",
        }),
        driver: CODEX_DRIVER,
        providerInstanceId: modelSelection.instanceId,
        providerSessionId,
        appThreadId: threadEvent.threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver: CODEX_DRIVER,
          nativeId: "native-thread",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        contextUsage: { usedTokens: 600_000, maxTokens: 1_048_576 },
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };

      yield* eventSink.write({ events: [threadEvent] });
      const storedEvents = yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
        event: {
          type: "provider_thread.updated",
          driver: CODEX_DRIVER,
          providerThread,
        },
      });

      const projection = yield* projectionStore.getThreadProjection(threadEvent.threadId);
      const storedDomainEvents = yield* eventStore.read({}).pipe(Stream.runCollect);
      const afterFirstEvent = yield* eventStore
        .read({ afterSequence: 1, threadId: threadEvent.threadId })
        .pipe(Stream.runCollect);
      const latestThreadSequence = yield* eventStore.latestSequence({
        threadId: threadEvent.threadId,
      });

      assert.equal(storedEvents.length, 1);
      assert.equal(storedEvents[0]?.event.type, "provider-thread.updated");
      assert.deepEqual(
        projection.providerThreads.map((thread) => thread.id),
        [providerThread.id],
      );
      assert.deepEqual(
        Array.from(storedDomainEvents).map((stored) => stored.event.type),
        ["thread.created", "provider-thread.updated"],
      );
      assert.deepEqual(
        Array.from(storedDomainEvents).map((stored) => stored.sequence),
        [1, 2],
      );
      assert.deepEqual(
        Array.from(afterFirstEvent).map((stored) => stored.event.type),
        ["provider-thread.updated"],
      );
      assert.equal(latestThreadSequence, 2);

      const compaction = {
        id: TurnItemId.make("compaction-1"),
        threadId: threadEvent.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: "Compacted",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "compaction",
        driver: CODEX_DRIVER,
        trigger: "auto",
        beforeTokenCount: 512_000,
      } satisfies OrchestrationV2TurnItem;
      const ingestItem = Effect.fn("test.ingestItem")(function* (
        turnItem: OrchestrationV2TurnItem,
      ) {
        const events = yield* ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId: threadEvent.threadId,
          event: { type: "turn_item.updated", driver: CODEX_DRIVER, turnItem },
        });
        return events.map(({ event }) => event.type);
      });
      const readUsage = projectionStore
        .getThreadProjection(threadEvent.threadId)
        .pipe(
          Effect.map(
            (snapshot) =>
              snapshot.providerThreads.find((entry) => entry.id === providerThread.id)
                ?.contextUsage,
          ),
        );
      assert.deepEqual(yield* ingestItem(compaction), [
        "turn-item.updated",
        "provider-thread.updated",
      ]);
      assert.exists(providerThread.contextUsage);
      assert.deepEqual(yield* readUsage, {
        ...providerThread.contextUsage,
        autoCompactThreshold: 512_000,
        autoCompactThresholdSource: "observed",
      });
      assert.deepEqual(yield* ingestItem({ ...compaction, afterTokenCount: 20_000 }), [
        "turn-item.updated",
      ]);
      yield* ingestItem({
        ...compaction,
        id: TurnItemId.make("compaction-2"),
        ordinal: 2,
        beforeTokenCount: 524_000,
      });
      assert.equal((yield* readUsage)?.autoCompactThreshold, 518_000);
      const ingestTurn = (compactsAutomatically?: boolean) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId: threadEvent.threadId,
          event: {
            type: "provider_turn.updated",
            driver: CODEX_DRIVER,
            providerTurn: {
              id: ProviderTurnId.make("turn:after-usage"),
              providerThreadId: providerThread.id,
              nodeId: NodeId.make("node:after-usage"),
              runAttemptId: null,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
              tokenUsage: {
                usedTokens: 20_000,
                updatedAt: DateTime.formatIso(now),
                ...(compactsAutomatically === undefined ? {} : { compactsAutomatically }),
              },
            },
          },
        });
      const readTurn = projectionStore
        .getThreadProjection(threadEvent.threadId)
        .pipe(Effect.map((snapshot) => snapshot.providerTurns[0]?.tokenUsage));
      yield* ingestTurn(false);
      assert.isUndefined((yield* readTurn)?.autoCompactThreshold);
      yield* ingestTurn();
      assert.equal((yield* readTurn)?.autoCompactThreshold, 518_000);
      yield* ingestItem({
        ...compaction,
        id: TurnItemId.make("compaction-3"),
        ordinal: 3,
        beforeTokenCount: 530_000,
      });
      assert.equal((yield* readTurn)?.autoCompactThreshold, 524_000);
      assert.equal((yield* readUsage)?.autoCompactThreshold, 524_000);
      const child = {
        ...providerThread,
        ownerNodeId: NodeId.make("node:child"),
        id: ProviderThreadId.make("provider-thread:child"),
      };
      const ingestThread = (snapshot: OrchestrationV2ProviderThread) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId: threadEvent.threadId,
          event: {
            type: "provider_thread.updated",
            driver: CODEX_DRIVER,
            providerThread: snapshot,
          },
        });
      const threadId = threadEvent.threadId;
      const currentRunId = RunId.make("run:after-usage");
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "run.created",
            threadId,
            occurredAt: now,
            payload: {
              id: currentRunId,
              threadId,
              ordinal: 1,
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              providerThreadId: providerThread.id,
              userMessageId: MessageId.make("message:after-usage"),
              rootNodeId: NodeId.make("node:after-usage"),
              activeAttemptId: null,
              status: "running",
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });
      yield* ingestThread(providerThread);
      yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId,
        runId: currentRunId,
        event: { type: "provider_thread.updated", driver: CODEX_DRIVER, providerThread },
      });
      assert.equal((yield* readUsage)?.autoCompactThreshold, 524_000);
      yield* ingestThread(child);
      yield* ingestItem({
        ...compaction,
        providerThreadId: child.id,
        nodeId: child.ownerNodeId,
        id: TurnItemId.make("compaction-child"),
        ordinal: 4,
        beforeTokenCount: 850_000,
      });
      yield* ingestItem({
        ...compaction,
        nodeId: child.ownerNodeId,
        id: TurnItemId.make("compaction-non-root"),
        ordinal: 5,
        beforeTokenCount: 900_000,
      });
      yield* ingestThread({
        ...providerThread,
        contextUsage: { usedTokens: 10_000, maxTokens: 1_048_576 },
      });
      assert.equal((yield* readUsage)?.autoCompactThreshold, 524_000);
      const run = yield* projectionStore.getRun(threadId, currentRunId);
      assert.exists(run);
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "run.updated",
            threadId,
            runId: currentRunId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });
      yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId,
        event: {
          type: "provider_thread.updated",
          driver: CODEX_DRIVER,
          providerThread,
          sessionScoped: true,
        },
      });
      assert.equal((yield* readUsage)?.autoCompactThreshold, 524_000);

      const store = yield* ContextWindowCalibration.ContextWindowCalibrationStore;
      const key = {
        driver: CODEX_DRIVER,
        instanceId: modelSelection.instanceId,
        modelId: "child-model",
      };
      yield* store.recordAutoCompaction({ ...key, beforeTokenCount: 100_000, maxTokens: 200_000 });
      yield* store.observeUsageWithoutCompaction({
        ...key,
        projectionScope: "previous",
        usedTokens: 150_000,
        maxTokens: 200_000,
      });
      const nativeTurn = {
        ...(yield* projectionStore.getThreadProjection(threadId)).providerTurns[0]!,
        id: ProviderTurnId.make("turn:child"),
        nodeId: child.ownerNodeId,
        model: key.modelId,
        ordinal: 2,
        tokenUsage: { usedTokens: 150_000, maxTokens: 200_000, updatedAt: DateTime.formatIso(now) },
      };
      const ingestChild = ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId,
        runId: currentRunId,
        event: { type: "provider_turn.updated", driver: CODEX_DRIVER, providerTurn: nativeTurn },
      });
      const before = yield* store.listObservedSummaries();
      yield* ingestChild;
      assert.deepEqual(yield* store.listObservedSummaries(), before);
      yield* ingestItem({
        ...compaction,
        id: TurnItemId.make("compaction-other-model"),
        nodeId: nativeTurn.nodeId,
        providerTurnId: nativeTurn.id,
        runId: currentRunId,
        ordinal: 6,
        beforeTokenCount: 170_000,
      });
      assert.deepEqual(yield* store.listObservedSummaries(), before);
      yield* ingestThread({
        ...providerThread,
        contextUsage: {
          usedTokens: 10_000,
          maxTokens: 1_048_576,
          compactsAutomatically: false,
        },
      });
      yield* ingestTurn();
      assert.isUndefined((yield* readTurn)?.autoCompactThreshold);
      yield* ingestChild;
      const childUsage = (yield* projectionStore.getThreadProjection(threadId)).providerTurns.find(
        (turn) => turn.id === nativeTurn.id,
      )?.tokenUsage;
      assert.exists(childUsage);
      assert.isUndefined(childUsage.autoCompactThreshold);
    }),
  );

  it.effect("skips a node update only when it matches the stored node", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      const threadId = threadEvent.threadId;
      yield* eventSink.write({ events: [threadEvent] });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const nodeId = NodeId.make(`${threadId}:approval`);
      const node: OrchestrationV2ExecutionNode = {
        id: nodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "approval_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      const ingestNode = (sent: OrchestrationV2ExecutionNode) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId,
          event: { type: "node.updated", driver: CODEX_DRIVER, node: sent },
        });

      yield* eventSink.withProviderBatch(
        Effect.gen(function* () {
          assert.lengthOf(yield* ingestNode(node), 1);
          assert.isEmpty(yield* ingestNode({ ...node }));
        }),
      );
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "node.updated",
            threadId,
            occurredAt: now,
            payload: { ...node, status: "completed", completedAt: now },
          },
        ],
      });
      assert.lengthOf(yield* ingestNode(node), 1);
      const projection = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(projection.nodes.find((entry) => entry.id === nodeId)?.status, "waiting");
    }),
  );

  it.effect("rolls back runs a provider rewound off its active branch", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      const threadId = threadEvent.threadId;
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const rewoundThreadId = idAllocator.derive.providerThread({
        driver: CODEX_DRIVER,
        nativeThreadId: "rewound-thread",
      });
      const otherThreadId = idAllocator.derive.providerThread({
        driver: CODEX_DRIVER,
        nativeThreadId: "other-thread",
      });
      const scopeId = CheckpointScopeId.make("checkpoint-scope:rewound");
      const seedRun = Effect.fnUntraced(function* (input: {
        readonly ordinal: number;
        readonly providerThreadId: ProviderThreadId;
        readonly status: "completed" | "interrupted" | "running";
        readonly nativeTurnId: string | null;
      }) {
        const runId = RunId.make(`run:rewound:${input.ordinal}`);
        const attemptId = RunAttemptId.make(`attempt:rewound:${input.ordinal}`);
        const nodeId = NodeId.make(`node:rewound:${input.ordinal}`);
        const providerTurnId = ProviderTurnId.make(`provider-turn:rewound:${input.ordinal}`);
        const completedAt = input.status === "running" ? null : now;
        const eventId = () => idAllocator.allocate.event({ threadId });
        const events: Array<OrchestrationV2DomainEvent> = [
          {
            id: yield* eventId(),
            type: "run.created",
            threadId,
            occurredAt: now,
            payload: {
              id: runId,
              threadId,
              ordinal: input.ordinal,
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              providerThreadId: input.providerThreadId,
              userMessageId: MessageId.make(`message:rewound:${input.ordinal}`),
              rootNodeId: nodeId,
              activeAttemptId: attemptId,
              status: input.status,
              requestedAt: now,
              startedAt: now,
              completedAt,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: yield* eventId(),
            type: "run-attempt.created",
            threadId,
            occurredAt: now,
            payload: {
              id: attemptId,
              runId,
              attemptOrdinal: 1,
              rootNodeId: nodeId,
              providerInstanceId: modelSelection.instanceId,
              providerThreadId: input.providerThreadId,
              providerTurnId,
              reason: "initial",
              status: input.status,
              startedAt: now,
              completedAt,
            },
          },
          {
            id: yield* eventId(),
            type: "provider-turn.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: providerTurnId,
              providerThreadId: input.providerThreadId,
              nodeId,
              runAttemptId: attemptId,
              nativeTurnRef:
                input.nativeTurnId === null
                  ? {
                      driver: CODEX_DRIVER,
                      nativeId: `synthetic:${input.ordinal}`,
                      strength: "weak",
                    }
                  : { driver: CODEX_DRIVER, nativeId: input.nativeTurnId, strength: "strong" },
              ordinal: input.ordinal,
              status: input.status,
              startedAt: now,
              completedAt,
            },
          },
          {
            id: yield* eventId(),
            type: "node.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: nodeId,
              threadId,
              runId,
              parentNodeId: null,
              rootNodeId: nodeId,
              kind: "root_turn",
              status: input.status,
              countsForRun: true,
              providerThreadId: input.providerThreadId,
              providerTurnId,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: scopeId,
              startedAt: now,
              completedAt,
            },
          },
          ...(input.status === "completed"
            ? [
                {
                  id: yield* eventId(),
                  type: "checkpoint.captured" as const,
                  threadId,
                  occurredAt: now,
                  payload: {
                    id: CheckpointId.make(`checkpoint:rewound:${input.ordinal}`),
                    threadId,
                    scopeId,
                    runId,
                    nodeId,
                    parentCheckpointId: null,
                    ordinalWithinScope: input.ordinal,
                    appRunOrdinal: input.ordinal,
                    ref: CheckpointRef.make(`refs/coop/checkpoints/rewound/${input.ordinal}`),
                    status: "ready" as const,
                    files: [],
                    capturedAt: now,
                  },
                },
              ]
            : []),
        ];
        yield* eventSink.write({ events });
        return runId;
      });

      yield* eventSink.write({ events: [threadEvent] });
      const otherProviderRun = yield* seedRun({
        ordinal: 1,
        providerThreadId: otherThreadId,
        status: "completed",
        nativeTurnId: "other-turn",
      });
      const keptRun = yield* seedRun({
        ordinal: 2,
        providerThreadId: rewoundThreadId,
        status: "completed",
        nativeTurnId: "kept-turn",
      });
      const abandonedRun = yield* seedRun({
        ordinal: 3,
        providerThreadId: rewoundThreadId,
        status: "completed",
        nativeTurnId: "abandoned-turn",
      });
      const unlocatedRun = yield* seedRun({
        ordinal: 4,
        providerThreadId: rewoundThreadId,
        status: "interrupted",
        nativeTurnId: null,
      });
      const rewindingRun = yield* seedRun({
        ordinal: 5,
        providerThreadId: rewoundThreadId,
        status: "running",
        nativeTurnId: null,
      });

      yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId,
        runId: rewindingRun,
        event: {
          type: "provider_thread.updated",
          driver: CODEX_DRIVER,
          providerThread: {
            id: rewoundThreadId,
            driver: CODEX_DRIVER,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver: CODEX_DRIVER,
              nativeId: "rewound-thread",
              strength: "strong",
            },
            nativeConversationHeadRef: {
              driver: CODEX_DRIVER,
              nativeId: "kept-turn-reply",
              strength: "strong",
            },
            status: "idle",
            firstRunOrdinal: 2,
            lastRunOrdinal: 5,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
          retainedNativeTurnIds: ["turn-started-outside-coop", "kept-turn"],
        },
      });

      const projection = yield* projectionStore.getThreadProjection(threadId);
      const runIds = [otherProviderRun, keptRun, abandonedRun, unlocatedRun, rewindingRun];
      assert.deepEqual(
        runIds.map((runId) => projection.runs.find((run) => run.id === runId)?.status),
        ["completed", "completed", "rolled_back", "rolled_back", "running"],
      );
      assert.deepEqual(
        runIds.map((runId) => projection.nodes.find((node) => node.runId === runId)?.status),
        ["completed", "completed", "rolled_back", "rolled_back", "running"],
      );
      assert.deepEqual(
        [otherProviderRun, keptRun, abandonedRun].map(
          (runId) =>
            projection.checkpoints.find((checkpoint) => checkpoint.runId === runId)?.status,
        ),
        ["ready", "ready", "stale"],
      );
      assert.equal(
        projection.providerThreads.find((thread) => thread.id === rewoundThreadId)?.lastRunOrdinal,
        5,
      );
    }),
  );

  it.effect(
    "treats successful provider terminal markers as non-persisted orchestration control signals",
    () =>
      Effect.gen(function* () {
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-event-terminal",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-event-terminal",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const normalized = yield* ingestor.normalize({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId,
          event: {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            providerThreadId: idAllocator.derive.providerThread({
              driver: CODEX_DRIVER,
              nativeThreadId: "native-thread",
            }),
            providerTurnId: idAllocator.derive.providerTurn({
              driver: CODEX_DRIVER,
              nativeTurnId: "native-turn",
            }),
            runOrdinal: 1,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          },
        });

        assert.deepEqual(normalized, []);
      }),
  );

  it.effect("persists an interrupted run's inherited terminal through the live run router", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      const priorRunId = RunId.make("run:provider-event-inherited:prior");
      const currentRunId = RunId.make("run:provider-event-inherited:current");
      const itemId = TurnItemId.make("turn-item:provider-event-inherited");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
      });
      const providerThreadId = idAllocator.derive.providerThread({
        driver: CODEX_DRIVER,
        nativeThreadId: "native-thread-inherited",
      });
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: CODEX_DRIVER,
        nativeTurnId: "native-turn-inherited",
      });
      const runningItem = {
        id: itemId,
        threadId: threadEvent.threadId,
        runId: priorRunId,
        nodeId: NodeId.make("node:provider-event-inherited"),
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 101,
        status: "running",
        title: "Inherited background command",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "command_execution",
        input: "sleep 60",
      } satisfies OrchestrationV2TurnItem;
      const terminalItem = {
        ...runningItem,
        status: "completed" as const,
        completedAt: now,
        updatedAt: now,
      };

      yield* eventSink.write({ events: [threadEvent] });
      yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
        runId: priorRunId,
        event: { type: "turn_item.updated", driver: CODEX_DRIVER, turnItem: runningItem },
      });

      const identity: ProviderEventRouteIdentity = {
        threadId: threadEvent.threadId,
        runId: currentRunId,
        attemptId: RunAttemptId.make("attempt:provider-event-inherited:current"),
        providerThreadId,
      };
      const inheritedBackgroundTurnItems = selectInheritedBackgroundTurnItems({
        threadId: threadEvent.threadId,
        currentProviderThreadId: providerThreadId,
        currentRunOrdinal: 2,
        runs: [
          {
            id: priorRunId,
            threadId: threadEvent.threadId,
            ordinal: 1,
            status: "interrupted",
          } as OrchestrationV2Run,
          {
            id: currentRunId,
            threadId: threadEvent.threadId,
            ordinal: 2,
            status: "running",
          } as OrchestrationV2Run,
        ],
        turnItems: [runningItem],
      });
      const routeState = makeProviderEventRoutingState({
        identity,
        inheritedBackgroundTurnItems,
        providerTurnId: null,
      });
      const terminalEvent = {
        type: "turn_item.updated",
        driver: CODEX_DRIVER,
        turnItem: terminalItem,
      } as const;
      const [accepted] = routeProviderEvent(terminalEvent, identity, routeState);
      assert.isTrue(accepted);

      const stored = yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
        runId: currentRunId,
        event: terminalEvent,
      });
      const projection = yield* projectionStore.getThreadProjection(threadEvent.threadId);
      const persisted = projection.turnItems.find((item) => item.id === itemId);

      assert.equal(stored.length, 1);
      assert.equal(stored[0]?.event.type, "turn-item.updated");
      assert.equal(persisted?.runId, priorRunId);
      assert.equal(persisted?.threadId, threadEvent.threadId);
      assert.equal(persisted?.status, "completed");
    }),
  );

  it.effect("persists a completed run's late background terminal exactly once", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      const priorRunId = RunId.make("run:provider-event-completed:prior");
      const currentRunId = RunId.make("run:provider-event-completed:current");
      const itemId = TurnItemId.make("turn-item:provider-event-completed");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
      });
      const providerThreadId = idAllocator.derive.providerThread({
        driver: CODEX_DRIVER,
        nativeThreadId: "native-thread-completed",
      });
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: CODEX_DRIVER,
        nativeTurnId: "native-turn-completed",
      });
      const runningItem = {
        id: itemId,
        threadId: threadEvent.threadId,
        runId: priorRunId,
        nodeId: NodeId.make("node:provider-event-completed"),
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 101,
        status: "running",
        title: "Completed run background command",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "command_execution",
        input: "sleep 60",
      } satisfies OrchestrationV2TurnItem;
      const terminalEvent = {
        type: "turn_item.updated",
        driver: CODEX_DRIVER,
        turnItem: {
          ...runningItem,
          status: "completed" as const,
          completedAt: now,
          updatedAt: now,
        },
      } as const;

      yield* eventSink.write({ events: [threadEvent] });
      yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
        runId: priorRunId,
        event: { type: "turn_item.updated", driver: CODEX_DRIVER, turnItem: runningItem },
      });

      const priorIdentity: ProviderEventRouteIdentity = {
        threadId: threadEvent.threadId,
        runId: priorRunId,
        attemptId: RunAttemptId.make("attempt:provider-event-completed:prior"),
        providerThreadId,
      };
      const currentIdentity: ProviderEventRouteIdentity = {
        threadId: threadEvent.threadId,
        runId: currentRunId,
        attemptId: RunAttemptId.make("attempt:provider-event-completed:current"),
        providerThreadId,
      };
      const inheritedBackgroundTurnItems = selectInheritedBackgroundTurnItems({
        threadId: threadEvent.threadId,
        currentProviderThreadId: providerThreadId,
        currentRunOrdinal: 2,
        runs: [
          {
            id: priorRunId,
            threadId: threadEvent.threadId,
            ordinal: 1,
            status: "completed",
          } as OrchestrationV2Run,
          {
            id: currentRunId,
            threadId: threadEvent.threadId,
            ordinal: 2,
            status: "running",
          } as OrchestrationV2Run,
        ],
        turnItems: [runningItem],
      });
      const routers = [
        {
          identity: priorIdentity,
          state: makeProviderEventRoutingState({
            identity: priorIdentity,
            providerTurnId: providerTurnId,
          }),
        },
        {
          identity: currentIdentity,
          state: makeProviderEventRoutingState({
            identity: currentIdentity,
            inheritedBackgroundTurnItems,
            providerTurnId: null,
          }),
        },
      ];
      const acceptedRouters = routers.filter(
        ({ identity, state }) => routeProviderEvent(terminalEvent, identity, state)[0],
      );

      yield* Effect.forEach(
        acceptedRouters,
        ({ identity }) =>
          ingestor.ingestNormalized({
            providerSessionId,
            providerInstanceId: modelSelection.instanceId,
            threadId: threadEvent.threadId,
            runId: identity.runId,
            event: terminalEvent,
          }),
        { concurrency: 1 },
      );

      const storedEvents = yield* eventStore
        .read({ threadId: threadEvent.threadId })
        .pipe(Stream.runCollect);
      const storedTerminals = Array.from(storedEvents).filter(
        (stored) =>
          stored.event.type === "turn-item.updated" &&
          stored.event.payload.id === itemId &&
          stored.event.payload.status === "completed",
      );

      assert.equal(storedTerminals.length, 1);
      assert.equal(acceptedRouters.length, 1);
      assert.equal(acceptedRouters[0]?.identity.runId, priorRunId);
    }),
  );

  it.effect.each(["interrupted", "control"] as const)(
    "dismisses only native questions when a provider turn ends with %s",
    (terminal) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const eventSink = yield* EventSink.EventSinkV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const threadEvent = yield* threadCreatedEvent(now);
        const threadId = threadEvent.threadId;
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThreadId = idAllocator.derive.providerThread({
          driver: CODEX_DRIVER,
          nativeThreadId: `${threadId}:questions`,
        });
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: CODEX_DRIVER,
          nativeTurnId: `${threadId}:questions`,
        });
        const otherTurnId = idAllocator.derive.providerTurn({
          driver: CODEX_DRIVER,
          nativeTurnId: `${threadId}:other-turn`,
        });
        const specs = [
          { key: "native", responseCapability: { type: "live", providerSessionId } },
          {
            key: "unavailable",
            responseCapability: { type: "not_resumable", reason: "Turn ended" },
          },
          { key: "message", responseCapability: { type: "message" } },
          { key: "answered", responseCapability: { type: "live", providerSessionId } },
          { key: "other-turn", responseCapability: { type: "live", providerSessionId } },
          { key: "approval", responseCapability: { type: "live", providerSessionId } },
          { key: "retained", responseCapability: { type: "live", providerSessionId } },
        ] as const;
        const fixtures = specs.map((spec, ordinal) => {
          const nodeId = NodeId.make(`${threadId}:${spec.key}`);
          const resolved = spec.key === "answered";
          const request: OrchestrationV2RuntimeRequest = {
            id: RuntimeRequestId.make(`${threadId}:${spec.key}`),
            nodeId,
            providerTurnId: spec.key === "other-turn" ? otherTurnId : providerTurnId,
            nativeRequestRef: null,
            kind: spec.key === "approval" ? "command" : "user_input",
            status: resolved ? "resolved" : "pending",
            responseCapability: spec.responseCapability,
            createdAt: now,
            resolvedAt: resolved ? now : null,
          };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: spec.key === "approval" ? "approval_request" : "user_input_request",
            status: resolved ? "completed" : "waiting",
            countsForRun: false,
            providerThreadId,
            providerTurnId: request.providerTurnId,
            nativeItemRef: null,
            runtimeRequestId: request.id,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: resolved ? now : null,
          };
          const item: OrchestrationV2TurnItem = {
            id: TurnItemId.make(`${threadId}:${spec.key}`),
            threadId,
            runId: null,
            nodeId,
            providerThreadId,
            providerTurnId: request.providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: resolved ? "completed" : "waiting",
            title: "Which option?",
            startedAt: now,
            completedAt: resolved ? now : null,
            updatedAt: now,
            ...(spec.key === "approval"
              ? { type: "approval_request", requestId: request.id, requestKind: "command" }
              : {
                  type: "user_input_request",
                  requestId: request.id,
                  questions: [],
                  ...(spec.key === "message" ? { responseMode: "message" as const } : {}),
                }),
          };
          return { key: spec.key, request, node, item };
        });
        const seedEvents: Array<OrchestrationV2DomainEvent> = [threadEvent];
        for (const fixture of fixtures) {
          for (const payload of [
            { type: "runtime-request.updated" as const, payload: fixture.request },
            { type: "node.updated" as const, payload: fixture.node },
            { type: "turn-item.updated" as const, payload: fixture.item },
          ]) {
            seedEvents.push({
              id: yield* idAllocator.allocate.event({ threadId }),
              threadId,
              occurredAt: now,
              ...payload,
            });
          }
        }
        yield* eventSink.write({ events: seedEvents });
        const retainedRuntimeRequestIds = [RuntimeRequestId.make(`${threadId}:retained`)];
        const input = {
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId,
          event:
            terminal === "control"
              ? {
                  type: "turn.terminal" as const,
                  driver: CODEX_DRIVER,
                  providerThreadId,
                  providerTurnId,
                  runOrdinal: 1,
                  status: "completed" as const,
                  failure: null,
                  threadDisposition: "reusable" as const,
                  retainedRuntimeRequestIds,
                }
              : {
                  type: "provider_turn.updated" as const,
                  driver: CODEX_DRIVER,
                  retainedRuntimeRequestIds,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId,
                    nodeId: NodeId.make(`${threadId}:root`),
                    runAttemptId: null,
                    nativeTurnRef: null,
                    ordinal: 1,
                    status: terminal,
                    startedAt: now,
                    completedAt: now,
                  },
                },
        };
        const stored = yield* ingestor.ingestNormalized(input);
        const projection = yield* projectionStore.getThreadProjection(threadId);
        for (const fixture of fixtures) {
          const closed = fixture.key === "native" || fixture.key === "unavailable";
          const request = projection.runtimeRequests.find(
            (item) => item.id === fixture.request.id,
          )!;
          const node = projection.nodes.find((item) => item.id === fixture.node.id)!;
          const item = projection.turnItems.find((item) => item.id === fixture.item.id)!;
          if (closed) {
            assert.equal(request.status, "cancelled");
            assert.isNotNull(request.resolvedAt);
            assert.equal(node.status, "cancelled");
            assert.isNotNull(node.completedAt);
            assert.equal(item.status, "cancelled");
            assert.isNotNull(item.completedAt);
          } else {
            assert.equal(request.status, fixture.request.status);
            assert.equal(node.status, fixture.node.status);
            assert.equal(item.status, fixture.item.status);
          }
        }
        assert.equal(
          stored.filter((entry) => entry.event.type === "runtime-request.updated").length,
          2,
        );
        assert.deepEqual(
          (yield* projectionStore.getPendingNativeUserInputs(
            threadId,
            providerTurnId,
          )).runtimeRequests.map((request) => request.id),
          retainedRuntimeRequestIds,
        );
        const replayed = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
        assert.equal(
          replayed.filter(
            (entry) =>
              entry.event.type === "runtime-request.updated" &&
              entry.event.payload.status === "cancelled",
          ).length,
          2,
        );
        const repeated = yield* ingestor.ingestNormalized(input);
        assert.isFalse(repeated.some((entry) => entry.event.type === "runtime-request.updated"));
      }),
  );

  it.effect(
    "preserves an answer committed after terminal normalization reads a pending question",
    () =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const threadEvent = yield* threadCreatedEvent(now);
        const threadId = threadEvent.threadId;
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThreadId = idAllocator.derive.providerThread({
          driver: CODEX_DRIVER,
          nativeThreadId: `${threadId}:race`,
        });
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: CODEX_DRIVER,
          nativeTurnId: `${threadId}:race`,
        });
        const nodeId = NodeId.make(`${threadId}:question`);
        const request: OrchestrationV2RuntimeRequest = {
          id: RuntimeRequestId.make(`${threadId}:question`),
          nodeId,
          providerTurnId,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId },
          createdAt: now,
          resolvedAt: null,
        };
        const node: OrchestrationV2ExecutionNode = {
          id: nodeId,
          threadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: nodeId,
          kind: "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          runtimeRequestId: request.id,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        };
        const item: OrchestrationV2TurnItem = {
          id: TurnItemId.make(`${threadId}:question`),
          threadId,
          runId: null,
          nodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: "Which option?",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "user_input_request",
          requestId: request.id,
          questions: [],
        };
        const seedEvents: Array<OrchestrationV2DomainEvent> = [threadEvent];
        for (const payload of [
          { type: "runtime-request.updated" as const, payload: request },
          { type: "node.updated" as const, payload: node },
          { type: "turn-item.updated" as const, payload: item },
        ])
          seedEvents.push({
            id: yield* idAllocator.allocate.event({ threadId }),
            threadId,
            occurredAt: now,
            ...payload,
          });
        yield* eventSink.write({ events: seedEvents });
        const normalized = yield* Deferred.make<void>();
        const releaseTerminalWrite = yield* Deferred.make<void>();
        const gatedSink = EventSink.EventSinkV2.of({
          ...eventSink,
          write: (input) =>
            Deferred.succeed(normalized, undefined).pipe(
              Effect.andThen(Deferred.await(releaseTerminalWrite)),
              Effect.andThen(eventSink.write(input)),
            ),
        });
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2.pipe(
          Effect.provide(Layer.fresh(ProviderEventIngestor.layer)),
          Effect.provideService(EventSink.EventSinkV2, gatedSink),
        );
        const terminal = yield* ingestor
          .ingestNormalized({
            providerSessionId,
            providerInstanceId: modelSelection.instanceId,
            threadId,
            event: {
              type: "provider_turn.updated",
              driver: CODEX_DRIVER,
              providerTurn: {
                id: providerTurnId,
                providerThreadId,
                nodeId,
                runAttemptId: null,
                nativeTurnRef: null,
                ordinal: 1,
                status: "completed",
                startedAt: now,
                completedAt: now,
              },
            },
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(normalized);
        const answers = { decision: "Use the existing workspace" };
        const responseEvents: Array<OrchestrationV2DomainEvent> = [];
        for (const payload of [
          {
            type: "runtime-request.updated" as const,
            payload: { ...request, status: "resolved" as const, answers, resolvedAt: now },
          },
          {
            type: "node.updated" as const,
            payload: { ...node, status: "completed" as const, completedAt: now },
          },
          {
            type: "turn-item.updated" as const,
            payload: { ...item, status: "completed" as const, completedAt: now },
          },
        ])
          responseEvents.push({
            id: yield* idAllocator.allocate.event({ threadId }),
            threadId,
            occurredAt: now,
            ...payload,
          });
        yield* eventSink.write({ events: responseEvents });
        yield* Deferred.succeed(releaseTerminalWrite, undefined);
        const committedTerminal = yield* Fiber.join(terminal);
        assert.deepEqual(
          committedTerminal.map((stored) => stored.event.type),
          ["provider-turn.updated"],
        );
        const projection = yield* projections.getThreadProjection(threadId);
        const answered = projection.runtimeRequests.find((entry) => entry.id === request.id)!;
        assert.equal(answered.status, "resolved");
        assert.deepEqual(answered.answers, answers);
        assert.equal(projection.nodes.find((entry) => entry.id === nodeId)!.status, "completed");
        assert.equal(
          projection.turnItems.find((entry) => entry.id === item.id)!.status,
          "completed",
        );
        const history = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
        assert.isFalse(
          history.some(
            (stored) =>
              stored.event.type === "runtime-request.updated" &&
              stored.event.payload.status === "cancelled",
          ),
        );
      }),
  );

  it.effect("persists a failed provider terminal as one expected error item", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const retryStartedAt = DateTime.makeUnsafe(DateTime.toEpochMillis(now) - 5_000);
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
      });
      const providerThreadId = idAllocator.derive.providerThread({
        driver: CODEX_DRIVER,
        nativeThreadId: "native-thread-failed",
      });
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: CODEX_DRIVER,
        nativeTurnId: "native-turn-failed",
      });

      yield* eventSink.write({ events: [threadEvent] });
      const stored = yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
        event: {
          type: "turn.terminal",
          driver: CODEX_DRIVER,
          providerThreadId,
          providerTurnId,
          runOrdinal: 1,
          failureItemOrdinal: 102,
          status: "failed",
          failure: makeProviderFailure({
            message: "Invalid reasoning effort.",
            code: "invalid_request",
            class: "validation_error",
          }),
          retry: {
            attempt: 3,
            maxAttempts: 3,
            retryDelayMs: 2_000,
          },
          retryStartedAt,
          threadDisposition: "reusable",
        },
      });

      const projection = yield* projectionStore.getThreadProjection(threadEvent.threadId);
      const errorItems = projection.visibleTurnItems.filter(
        (candidate) => candidate.item.type === "error",
      );

      assert.equal(stored.length, 1);
      assert.equal(stored[0]?.event.type, "turn-item.updated");
      assert.equal(errorItems.length, 1);
      const errorItem = errorItems[0]?.item;
      assert.equal(errorItem?.type, "error");
      if (errorItem?.type !== "error") return;
      assert.equal(errorItem.failure.message, "Invalid reasoning effort.");
      assert.equal(errorItem.failure.code, "invalid_request");
      assert.deepEqual(errorItem.retry, {
        attempt: 3,
        maxAttempts: 3,
        retryDelayMs: 2_000,
      });
      const errorStartedAt = errorItem.startedAt;
      assert.ok(errorStartedAt);
      assert.equal(DateTime.toEpochMillis(errorStartedAt), DateTime.toEpochMillis(retryStartedAt));
      assert.equal(errorItem.providerThreadId, providerThreadId);
      assert.equal(errorItem.providerTurnId, providerTurnId);
    }),
  );

  it.effect("stores tool image bytes only where a tool-output-image asset serves them", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
      });
      const readBase64 = Buffer.alloc(30_000, 7).toString("base64");
      const screenshotBase64 = Buffer.alloc(20_000, 9).toString("base64");
      const toolItem = (
        id: string,
        ordinal: number,
        toolName: string,
        output: unknown,
      ): OrchestrationV2TurnItem => ({
        id: TurnItemId.make(id),
        threadId: threadEvent.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: toolName,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "dynamic_tool",
        toolName,
        input: {},
        output,
      });
      const read = toolItem("turn-item:read-image", 1, "Read", {
        type: "image",
        file: { base64: readBase64, type: "image/png", originalSize: 30_000 },
      });
      const screenshot = toolItem("turn-item:screenshot", 2, "mcp__coop-code__device_screenshot", {
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: screenshotBase64 },
          },
        ],
      });

      yield* eventSink.write({ events: [threadEvent] });
      for (const turnItem of [read, screenshot]) {
        yield* ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId: threadEvent.threadId,
          event: { type: "turn_item.updated", driver: CODEX_DRIVER, turnItem },
        });
      }

      const storedEvents = yield* eventStore
        .read({ threadId: threadEvent.threadId, eventType: "turn-item.updated" })
        .pipe(Stream.runCollect);
      const storedJson = JSON.stringify(Array.from(storedEvents, (stored) => stored.event));
      const projectedRead = yield* projectionStore.getTurnItem({
        threadId: threadEvent.threadId,
        itemId: read.id,
      });
      const projectedScreenshot = yield* projectionStore.getTurnItem({
        threadId: threadEvent.threadId,
        itemId: screenshot.id,
      });

      assert.equal(storedJson.includes(readBase64), false);
      assert.equal(storedJson.includes(screenshotBase64), true);
      assert.deepEqual(projectedRead?.type === "dynamic_tool" ? projectedRead.output : null, {
        type: "image",
        file: { type: "image/png", originalSize: 30_000, sizeBytes: 30_000 },
      });
      assert.deepEqual(
        toolOutputImages(
          projectedScreenshot?.type === "dynamic_tool" ? projectedScreenshot.output : null,
        ),
        [{ mimeType: "image/png", data: screenshotBase64 }],
      );
    }),
  );

  it.effect("keeps a steered message pending until the provider reports it read", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
      });
      const runId = RunId.make("run:steer-read");
      const messageId = MessageId.make("message:steer-read");
      const steer: OrchestrationV2TurnItem = {
        id: idAllocator.derive.userTurnItem({ messageId }),
        threadId: threadEvent.threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "user_message",
        createdBy: "user",
        creationSource: "web",
        messageId,
        inputIntent: "steer",
        text: "Steer behind a command",
        attachments: [],
      };
      yield* eventSink.write({ events: [threadEvent] });
      const ingest = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId: threadEvent.threadId,
          event,
        });
      const projected = projectionStore.getTurnItem({
        threadId: threadEvent.threadId,
        itemId: steer.id,
      });
      const steerUpdated = (status: "pending" | "completed") =>
        ingest({
          type: "steer.updated",
          driver: CODEX_DRIVER,
          threadId: threadEvent.threadId,
          runId,
          messageId,
          status,
        });

      yield* ingest({ type: "turn_item.updated", driver: CODEX_DRIVER, turnItem: steer });
      yield* steerUpdated("pending");
      assert.deepInclude(yield* projected, { status: "pending", completedAt: null });
      yield* steerUpdated("completed");
      assert.equal((yield* projected)?.status, "completed");
    }),
  );

  it.effect("stores a bounded copy of a large file-change diff in both SQLite tables", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
      });
      const largeDiff = `@@ -0,0 +1 @@\n${"+generated line\n".repeat(150_000)}`;
      const fileChange = (
        id: string,
        ordinal: number,
        diffStr: string,
      ): OrchestrationV2TurnItem => ({
        id: TurnItemId.make(id),
        threadId: threadEvent.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "file_change",
        fileName: "src/generated.ts",
        diffStr,
      });
      const large = fileChange("turn-item:large-diff", 1, largeDiff);
      const small = fileChange("turn-item:small-diff", 2, "@@ -1 +1 @@\n-old\n+new\n");

      yield* eventSink.write({ events: [threadEvent] });
      for (const turnItem of [large, small]) {
        yield* ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId: threadEvent.threadId,
          event: { type: "turn_item.updated", driver: CODEX_DRIVER, turnItem },
        });
      }

      const sql = yield* SqlClient.SqlClient;
      const storedBytes = yield* sql<{ readonly events: number; readonly projection: number }>`
        SELECT
          (SELECT SUM(LENGTH(payload_json)) FROM orchestration_events
            WHERE stream_id = ${threadEvent.threadId} AND event_type = 'turn-item.updated') AS events,
          (SELECT SUM(LENGTH(payload_json)) FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadEvent.threadId}) AS projection
      `;
      const projectedLarge = yield* projectionStore.getTurnItem({
        threadId: threadEvent.threadId,
        itemId: large.id,
      });
      const projectedSmall = yield* projectionStore.getTurnItem({
        threadId: threadEvent.threadId,
        itemId: small.id,
      });

      assert.isAbove(largeDiff.length, 2_000_000);
      assert.isBelow(storedBytes[0]!.events, 100_000);
      assert.isBelow(storedBytes[0]!.projection, 100_000);
      assert.isTrue(projectedLarge?.type === "file_change");
      if (projectedLarge?.type !== "file_change") return;
      assert.equal(projectedLarge.fileName, "src/generated.ts");
      assert.isBelow(projectedLarge.diffStr?.length ?? 0, 40_000);
      assert.isTrue(largeDiff.startsWith(projectedLarge.diffStr?.split("\n…")[0] ?? "-"));
      assert.deepEqual(projectedSmall, small);
    }),
  );

  it.effect("routes provider-owned child artifacts to their child app thread", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const rootEvent = yield* threadCreatedEvent(now);
      if (rootEvent.type !== "thread.created") {
        throw new Error("Expected a thread.created fixture event");
      }
      const childThreadId = idAllocator.derive.threadFromProviderThread({
        driver: CODEX_DRIVER,
        nativeThreadId: "native-subagent-thread",
      });
      const childRootNodeId = NodeId.make("node:subagent-root");
      const childThread: OrchestrationV2AppThread = {
        ...rootEvent.payload,
        id: childThreadId,
        title: "inspect package",
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: rootEvent.threadId,
          relationshipToParent: "subagent",
          rootThreadId: rootEvent.threadId,
        },
        forkedFrom: {
          type: "node",
          nodeId: NodeId.make("node:parent-subagent"),
        },
      };
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: rootEvent.threadId,
      });

      const failedSpans: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (time, exit) => {
            end(time, exit);
            if (Exit.isFailure(exit)) failedSpans.push(span.name);
          };
          return span;
        },
      });
      const threadEvents = yield* ingestor
        .normalize({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId: rootEvent.threadId,
          event: {
            type: "app_thread.created",
            driver: CODEX_DRIVER,
            appThread: childThread,
          },
        })
        .pipe(Effect.withTracer(tracer));
      // A new child's existence check expects a miss; a failed span there reads as an error in Tempo.
      assert.deepEqual(failedSpans, []);
      const messageEvents = yield* ingestor.normalize({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId: rootEvent.threadId,
        event: {
          type: "message.updated",
          driver: CODEX_DRIVER,
          message: {
            createdBy: "agent",
            creationSource: "provider",
            id: MessageId.make("message:subagent-response"),
            threadId: childThreadId,
            runId: null,
            nodeId: childRootNodeId,
            role: "assistant",
            text: "Subagent result",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        },
      });

      assert.equal(threadEvents[0]?.type, "thread.created");
      assert.equal(threadEvents[0]?.threadId, childThreadId);
      assert.equal(messageEvents[0]?.type, "message.updated");
      assert.equal(messageEvents[0]?.threadId, childThreadId);
    }),
  );

  it.effect.each([
    { parentMoved: false, failure: null, temporaryBranch: "coop/abcd1234" },
    { parentMoved: true, failure: null, temporaryBranch: "coop/abcd1234" },
    { parentMoved: false, failure: "write", temporaryBranch: "coop/abcd1234" },
    { parentMoved: false, failure: "git", temporaryBranch: "coop/abcd1234" },
    { parentMoved: false, failure: null, temporaryBranch: "my-prefix/abcd1234" },
  ])(
    "rechecks a pending native child's branch after the rename scan: %j",
    ({ parentMoved, failure, temporaryBranch }) =>
      Effect.gen(function* () {
        const { worktreePath, command } = yield* makeSharedWorktree;
        if (temporaryBranch !== "coop/abcd1234")
          yield* command(worktreePath, ["branch", "-m", temporaryBranch]);
        const git = yield* GitVcsDriver.GitVcsDriver;
        const now = yield* DateTime.now;
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const rootEvent = yield* threadCreatedEvent(now);
        if (rootEvent.type !== "thread.created") throw new Error("Expected thread fixture");
        const parent = {
          ...rootEvent.payload,
          branch: temporaryBranch,
          worktreePath,
        };
        yield* eventSink.write({ events: [{ ...rootEvent, payload: parent }] });
        const childId = ids.derive.threadFromProviderThread({
          driver: CODEX_DRIVER,
          nativeThreadId: `child-created-during-rename:${parentMoved}:${failure}:${temporaryBranch}`,
        });
        const beforeCommit = yield* Deferred.make<
          void,
          ProviderEventIngestor.ProviderEventIngestorV2Error
        >();
        const allowCommit = yield* Deferred.make<void>();
        let correctionWrites = 0;
        const gatedSink = EventSink.EventSinkV2.of({
          ...eventSink,
          write: (input) => {
            if (
              input.events.some(
                (event) => event.type === "thread.metadata-updated" && event.threadId === childId,
              )
            ) {
              correctionWrites++;
              if (failure === "write" && correctionWrites === 1)
                return Effect.fail(new EventSink.EventSinkWriteError({ eventCount: 1 }));
            }
            return input.events.some(
              (event) => event.type === "thread.created" && event.threadId === childId,
            )
              ? Deferred.succeed(beforeCommit, undefined).pipe(
                  Effect.andThen(Deferred.await(allowCommit)),
                  Effect.andThen(eventSink.write(input)),
                )
              : eventSink.write(input);
          },
        });
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2.pipe(
          Effect.provide(Layer.fresh(ProviderEventIngestor.layer)),
          Effect.provideService(EventSink.EventSinkV2, gatedSink),
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            resolveBranchName: (cwd, refName) =>
              failure === "git"
                ? Effect.fail(
                    new GitCommandError({
                      operation: "ingestor-test",
                      cwd,
                      command: "rev-parse",
                      detail: "Read failed",
                    }),
                  )
                : git.resolveBranchName(cwd, refName),
          }),
        );
        const providerSessionId = yield* ids.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: parent.id,
        });
        const creationInput = {
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId: parent.id,
          event: {
            type: "app_thread.created",
            driver: CODEX_DRIVER,
            appThread: {
              ...parent,
              id: childId,
              lineage: {
                parentThreadId: parent.id,
                rootThreadId: parent.id,
                relationshipToParent: "subagent",
              },
            },
          },
        } satisfies ProviderEventIngestor.ProviderEventIngestInput;
        const creation = yield* ingestor.ingestNormalized(creationInput).pipe(
          Effect.tapCause((cause) => Deferred.failCause(beforeCommit, cause)),
          Effect.forkScoped,
        );
        yield* Deferred.await(beforeCommit);
        yield* command(worktreePath, ["branch", "-m", "generated-branch"]);
        yield* eventSink.write({
          events: [
            {
              ...rootEvent,
              id: yield* ids.allocate.event({ threadId: parent.id }),
              type: "thread.metadata-updated",
              payload: {
                ...parent,
                branch: parentMoved ? "user/checkout" : "generated-branch",
                worktreePath: parentMoved ? `${worktreePath}-moved` : worktreePath,
              },
            },
          ],
        });
        const snapshot = yield* projections.getShellSnapshot();
        assert.isFalse(
          [...snapshot.threads, ...snapshot.archivedThreads].some(
            (thread) =>
              thread.worktreePath === parent.worktreePath && thread.branch === parent.branch,
          ),
        );
        yield* Deferred.succeed(allowCommit, undefined);
        const stored = yield* Fiber.join(creation);
        assert.equal(stored[0]?.event.type, "thread.created");
        const child = yield* projections.getThread(childId);
        assert.equal(child.branch, failure === null ? "generated-branch" : parent.branch);
        assert.equal(child.worktreePath, parent.worktreePath);
        assert.equal(correctionWrites, failure === "git" ? 0 : 1);
        assert.deepEqual(yield* ingestor.ingestNormalized(creationInput), []);
      }),
  );

  // regression: #20079 the renamed-branch correction must not rewrite a child that needs none
  it.effect.each(["explicit", "detached"])(
    "preserves a native child's branch when the checkout needs no correction: %s",
    (scenario) =>
      Effect.gen(function* () {
        const { worktreePath, command } = yield* makeSharedWorktree;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const branch = scenario === "explicit" ? "child-feature" : "coop/abcd1234";
        if (scenario === "explicit") yield* command(worktreePath, ["branch", "-m", branch]);
        if (scenario === "detached") yield* command(worktreePath, ["checkout", "--detach"]);
        const now = yield* DateTime.now;
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const root = yield* threadCreatedEvent(now);
        if (root.type !== "thread.created") throw new Error("Expected thread fixture");
        yield* sink.write({
          events: [
            { ...root, payload: { ...root.payload, branch: "parent-feature", worktreePath } },
          ],
        });
        const childId = ids.derive.threadFromProviderThread({
          driver: CODEX_DRIVER,
          nativeThreadId: `no-correction:${scenario}`,
        });
        let gitReads = 0;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2.pipe(
          Effect.provide(Layer.fresh(ProviderEventIngestor.layer)),
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            resolveBranchName: (cwd, refName) => {
              gitReads++;
              return git.resolveBranchName(cwd, refName);
            },
          }),
        );
        const stored = yield* ingestor.ingestNormalized({
          providerSessionId: yield* ids.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId: root.threadId,
          }),
          providerInstanceId: modelSelection.instanceId,
          threadId: root.threadId,
          event: {
            type: "app_thread.created",
            driver: CODEX_DRIVER,
            appThread: {
              ...root.payload,
              id: childId,
              branch,
              worktreePath,
              lineage: {
                parentThreadId: root.threadId,
                rootThreadId: root.threadId,
                relationshipToParent: "subagent",
              },
            },
          },
        });
        assert.equal((yield* projections.getThread(childId)).branch, branch);
        assert.equal(stored.length, 1);
        assert.equal(gitReads, 1);
      }),
  );

  it.effect("updates provider child metadata without recreating its saved thread", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const rootEvent = yield* threadCreatedEvent(now);
      if (rootEvent.type !== "thread.created") throw new Error("Expected thread fixture");
      const childThreadId = idAllocator.derive.threadFromProviderThread({
        driver: CODEX_DRIVER,
        nativeThreadId: "workflow-member-metadata",
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: rootEvent.threadId,
      });
      const offered = {
        ...rootEvent.payload,
        id: childThreadId,
        title: "Inspect checkout",
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: rootEvent.threadId,
          relationshipToParent: "subagent" as const,
          rootThreadId: rootEvent.threadId,
        },
      };
      const ingest = (appThread: OrchestrationV2AppThread) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId: rootEvent.threadId,
          event: { type: "app_thread.created", driver: CODEX_DRIVER, appThread },
        });
      yield* eventSink.write({ events: [rootEvent] });
      const created = yield* Effect.all([ingest(offered), ingest(offered)], {
        concurrency: "unbounded",
      });
      assert.deepEqual(
        created.flat().map((stored) => stored.event.type),
        ["thread.created"],
      );
      const saved = {
        ...offered,
        archivedAt: now,
        deletedAt: null,
        activeProviderThreadId: rootEvent.payload.activeProviderThreadId,
        branch: "user/checkout",
      };
      yield* eventSink.write({
        events: [
          {
            ...rootEvent,
            id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
            threadId: childThreadId,
            type: "thread.archived",
            payload: saved,
          },
        ],
      });
      for (const metadata of [
        { title: "Review checkout", modelSelection },
        { title: "Review checkout", modelSelection: { ...modelSelection, model: "gpt-6.1-sol" } },
      ]) {
        const updated = yield* ingest({ ...offered, ...metadata });
        assert.deepEqual(
          updated.map((stored) => stored.event.type),
          ["thread.metadata-updated"],
        );
        const thread = yield* projectionStore.getThread(childThreadId);
        assert.deepEqual(thread, { ...saved, ...metadata, updatedAt: thread.updatedAt });
      }
      assert.deepEqual(
        yield* ingest({
          ...offered,
          title: "Review checkout",
          modelSelection: { ...modelSelection, model: "gpt-6.1-sol" },
        }),
        [],
      );
      yield* eventSink.write({
        events: [
          {
            ...rootEvent,
            id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
            threadId: childThreadId,
            type: "thread.deleted",
            payload: { ...saved, deletedAt: now },
          },
        ],
      });
      assert.deepEqual(yield* ingest(offered), []);
      const stale = yield* eventSink.write({
        guardPendingUserInputCancellations: true,
        events: [
          {
            ...rootEvent,
            id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
            threadId: childThreadId,
            type: "thread.metadata-updated",
            payload: offered,
          },
        ],
      });
      assert.deepEqual(stale, []);
      assert.isNull(yield* projectionStore.findThread(childThreadId));
    }),
  );

  it.effect(
    "recovers a missing Claude child once and preserves saved metadata on later recovery",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const rootEvent = yield* threadCreatedEvent(now);
        if (rootEvent.type !== "thread.created") throw new Error("Expected thread fixture");
        const driver = ProviderDriverKind.make("claude");
        const providerInstanceId = ProviderInstanceId.make("claude");
        const childThreadId = idAllocator.derive.threadFromProviderThread({
          driver,
          nativeThreadId: "recovered-claude-child",
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId,
          threadId: rootEvent.threadId,
        });
        const recovered: OrchestrationV2AppThread = {
          ...rootEvent.payload,
          id: childThreadId,
          title: "Recovered subagent",
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "claude-sonnet-4-6" },
          activeProviderThreadId: null,
          createdBy: "agent",
          creationSource: "provider",
          lineage: {
            parentThreadId: rootEvent.threadId,
            relationshipToParent: "subagent",
            rootThreadId: rootEvent.threadId,
          },
        };
        const ingest = (appThread: OrchestrationV2AppThread, createOnly: boolean) =>
          ingestor.ingestNormalized({
            providerSessionId,
            providerInstanceId,
            threadId: rootEvent.threadId,
            event: { type: "app_thread.created", driver, appThread, createOnly },
          });
        yield* eventSink.write({ events: [rootEvent] });
        const created = yield* Effect.all([ingest(recovered, true), ingest(recovered, true)], {
          concurrency: "unbounded",
        });
        assert.deepEqual(
          created.flat().map((stored) => stored.event.type),
          ["thread.created"],
        );
        assert.deepEqual(yield* projectionStore.getThread(childThreadId), recovered);

        yield* ingest(
          {
            ...recovered,
            title: "Review authentication",
            modelSelection: { instanceId: providerInstanceId, model: "claude-opus-4-6" },
          },
          false,
        );
        const saved = yield* projectionStore.getThread(childThreadId);
        assert.equal(saved.title, "Review authentication");
        assert.equal(saved.modelSelection.model, "claude-opus-4-6");
        assert.deepEqual(yield* ingest(recovered, true), []);
        assert.deepEqual(yield* projectionStore.getThread(childThreadId), saved);
      }),
  );

  it.effect("moves a native subagent's thread to its later model through a database lock", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const rootEvent = yield* threadCreatedEvent(now);
      if (rootEvent.type !== "thread.created") {
        throw new Error("Expected a thread.created fixture event");
      }
      const childThreadId = idAllocator.derive.threadFromProviderThread({
        driver: CODEX_DRIVER,
        nativeThreadId: "native-late-model-subagent",
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: rootEvent.threadId,
      });
      const ingest = (event: ProviderEventIngestor.ProviderEventIngestInput["event"]) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId: rootEvent.threadId,
          event,
        });
      yield* eventSink.write({ events: [rootEvent] });
      yield* ingest({
        type: "app_thread.created",
        driver: CODEX_DRIVER,
        appThread: {
          ...rootEvent.payload,
          id: childThreadId,
          title: "review design",
          modelSelection: {
            ...modelSelection,
            options: [{ id: "reasoningEffort", value: "xhigh" }],
          },
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: rootEvent.threadId,
            relationshipToParent: "subagent",
            rootThreadId: rootEvent.threadId,
          },
        },
      });
      const subagentUpdated = {
        type: "subagent.updated",
        driver: CODEX_DRIVER,
        subagent: {
          id: NodeId.make("node:late-model-subagent"),
          threadId: rootEvent.threadId,
          runId: null,
          parentNodeId: NodeId.make("node:root"),
          origin: "provider_native",
          createdBy: "agent",
          driver: CODEX_DRIVER,
          providerInstanceId: modelSelection.instanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Review the design",
          title: "review design",
          model: "gpt-6.1-sol",
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      } satisfies ProviderEventIngestor.ProviderEventIngestInput["event"];

      const first = yield* ingest(subagentUpdated);
      const repeated = yield* ingest(subagentUpdated);
      const childThread = yield* projectionStore.getThread(childThreadId);

      assert.deepEqual(
        first.map((stored) => [stored.event.type, stored.event.threadId]),
        [
          ["subagent.updated", rootEvent.threadId],
          ["thread.model-selection-updated", childThreadId],
        ],
      );
      assert.deepEqual(
        repeated.map((stored) => stored.event.type),
        ["subagent.updated"],
      );
      assert.deepEqual(childThread.modelSelection, {
        instanceId: modelSelection.instanceId,
        model: "gpt-6.1-sol",
      });

      const reportedSelection = {
        instanceId: modelSelection.instanceId,
        model: "gpt-6.1-sol",
        options: [{ id: "reasoningEffort", value: "low" }],
      };
      const reported = yield* ingest({
        ...subagentUpdated,
        subagent: { ...subagentUpdated.subagent, modelSelection: reportedSelection },
      });
      assert.deepEqual(
        reported.map((stored) => stored.event.type),
        ["subagent.updated", "thread.model-selection-updated"],
      );
      assert.deepEqual(
        (yield* projectionStore.getThread(childThreadId)).modelSelection,
        reportedSelection,
      );

      const recovered = yield* ingest(subagentUpdated);
      assert.deepEqual(
        recovered.map((stored) => stored.event.type),
        ["subagent.updated"],
      );
      assert.deepEqual(
        (yield* projectionStore.getThread(childThreadId)).modelSelection,
        reportedSelection,
      );
    }).pipe(
      // Fresh: the shared test layer has already built the ingestor this replaces.
      Effect.provide(
        Layer.fresh(
          layerFailingWrites([lockTimeout, lockTimeout], (events) =>
            events.some((event) => event.type === "thread.model-selection-updated"),
          ),
        ),
      ),
    ),
  );
});

const ingestCompletedProviderTurn = (
  guard: Pick<
    Parameters<ProviderEventIngestor.ProviderEventIngestorV2Shape["ingestNormalized"]>[0],
    "writeIfRunCurrent" | "writeIfProviderThreadOwner"
  >,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const eventSink = yield* EventSink.EventSinkV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const threadEvent = yield* threadCreatedEvent(now);
    yield* eventSink.write({ events: [threadEvent] });
    const providerTurnId = ProviderTurnId.make("provider-turn:locked");
    const exit = yield* ingestor
      .ingestNormalized({
        providerSessionId: yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: threadEvent.threadId,
        }),
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
        event: {
          type: "provider_turn.updated",
          driver: CODEX_DRIVER,
          providerTurn: {
            id: providerTurnId,
            providerThreadId: ProviderThreadId.make("provider-thread:locked"),
            nodeId: NodeId.make("node:locked-turn"),
            runAttemptId: null,
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        },
        ...guard,
      })
      .pipe(Effect.exit);
    const projection = yield* projectionStore.getThreadProjection(threadEvent.threadId);
    return { exit, providerTurnId, persisted: projection.providerTurns.map((turn) => turn.id) };
  });

// Neither guard matches a stored run, so a guarded write correctly commits nothing.
const runId = RunId.make("run:locked");
const activeAttemptId = RunAttemptId.make("attempt:locked");
it.effect.each([
  { route: "write", guard: {} },
  {
    route: "writeIfRunCurrent",
    guard: { writeIfRunCurrent: { runId, activeAttemptId, expectedStatus: "running" } },
  },
  {
    route: "writeIfProviderThreadOwner",
    guard: {
      writeIfProviderThreadOwner: {
        providerThreadId: ProviderThreadId.make("provider-thread:locked"),
        runId,
        activeAttemptId,
        expectedLastRunOrdinal: 1,
      },
    },
  },
] as const)("a provider event $route outlasts a brief database lock", ({ route, guard }) =>
  Effect.gen(function* () {
    const { exit, providerTurnId, persisted } = yield* ingestCompletedProviderTurn(guard);
    assert.isTrue(Exit.isSuccess(exit));
    assert.deepEqual(persisted, route === "write" ? [providerTurnId] : []);
  }).pipe(Effect.provide(layerFailingWrites([lockTimeout, lockTimeout]))),
);

// The write after the queued errors would succeed, so failing proves the retries stopped.
it.effect.each([
  { failure: "stays locked", errors: [lockTimeout, lockTimeout, lockTimeout] },
  { failure: "fails for another reason", errors: [constraintFailure] },
])("fails a provider event write that $failure", ({ errors }) =>
  Effect.gen(function* () {
    const { exit, persisted } = yield* ingestCompletedProviderTurn({});
    assert.instanceOf(
      Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined,
      ProviderEventIngestor.ProviderEventPublishError,
    );
    assert.isEmpty(persisted);
  }).pipe(Effect.provide(layerFailingWrites(errors))),
);

it.effect(
  "isolates parent plans from sidechain/subagent tool calls and deduplicates against authoritative task_plan",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const allocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      const threadId = threadEvent.threadId;
      const runId = RunId.make("run:plan-isolation");
      const rootNodeId = NodeId.make("node:root-plan");
      const subagentNodeId = NodeId.make("node:subagent-plan");
      const childToolNodeId = NodeId.make("node:subagent-tool");
      yield* sink.write({
        events: [
          threadEvent,
          {
            id: yield* allocator.allocate.event({ threadId }),
            type: "node.updated",
            threadId,
            runId,
            nodeId: subagentNodeId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: subagentNodeId,
              threadId,
              runId,
              parentNodeId: rootNodeId,
              rootNodeId,
              kind: "subagent",
              status: "running",
              countsForRun: false,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          },
          {
            id: yield* allocator.allocate.event({ threadId }),
            type: "node.updated",
            threadId,
            runId,
            nodeId: childToolNodeId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: childToolNodeId,
              threadId,
              runId,
              parentNodeId: subagentNodeId,
              rootNodeId,
              kind: "tool_call",
              status: "running",
              countsForRun: false,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
      const providerSessionId = yield* allocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const ingestDynamicTool = (input: {
        readonly id: string;
        readonly toolName: string;
        readonly payload: unknown;
        readonly parentItemId?: TurnItemId | null;
        readonly nodeId?: NodeId;
        readonly ordinal: number;
      }) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId,
          runId,
          nodeId: input.nodeId ?? rootNodeId,
          event: {
            type: "turn_item.updated",
            driver: CODEX_DRIVER,
            turnItem: {
              id: TurnItemId.make(input.id),
              threadId,
              runId,
              nodeId: input.nodeId ?? rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: input.parentItemId ?? null,
              ordinal: input.ordinal,
              type: "dynamic_tool",
              status: "completed",
              title: input.toolName,
              toolName: input.toolName,
              input: input.payload,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        });

      // Parent write_todos synthesizes todo_list plan.
      const fromTodo = yield* ingestDynamicTool({
        id: "item-parent-todo",
        toolName: "write_todos",
        payload: {
          todos: [
            { id: "1", content: "Inspect server", status: "completed" },
            { id: "2", content: "Run tests", status: "in_progress" },
          ],
        },
        ordinal: 1,
      });
      assert.isTrue(fromTodo.some((stored) => stored.event.type === "plan.updated"));

      // Sidechain (parentItemId), parent_tool_use_id marker, and subagent node MUST be ignored.
      const fromParentItem = yield* ingestDynamicTool({
        id: "item-sidechain-1",
        toolName: "todowrite",
        parentItemId: TurnItemId.make("task-parent"),
        payload: { todos: [{ id: "1", content: "Subagent hijack", status: "pending" }] },
        ordinal: 2,
      });
      assert.isFalse(fromParentItem.some((stored) => stored.event.type === "plan.updated"));
      const fromMarker = yield* ingestDynamicTool({
        id: "item-sidechain-2",
        toolName: "task_plan",
        payload: {
          parent_tool_use_id: "toolu_parent",
          steps: [{ id: "1", title: "Marker hijack", status: "pending" }],
        },
        ordinal: 3,
      });
      assert.isFalse(fromMarker.some((stored) => stored.event.type === "plan.updated"));
      const fromSubagentNode = yield* ingestDynamicTool({
        id: "item-sidechain-3",
        toolName: "task_plan",
        nodeId: childToolNodeId,
        payload: { steps: [{ id: "1", title: "Subagent node hijack", status: "pending" }] },
        ordinal: 4,
      });
      assert.isFalse(fromSubagentNode.some((stored) => stored.event.type === "plan.updated"));

      // Duplicate & regressing task_plan tool-stream echoes must be deduped / rejected.
      const duplicate = yield* ingestDynamicTool({
        id: "item-dup-plan",
        toolName: "Run mcp_coop-code_task_plan",
        payload: {
          steps: [
            { id: "1", title: "Inspect server", status: "completed" },
            { id: "2", title: "Run tests", status: "in_progress" },
          ],
        },
        ordinal: 5,
      });
      assert.isFalse(duplicate.some((stored) => stored.event.type === "plan.updated"));
      const regressing = yield* ingestDynamicTool({
        id: "item-stale-plan",
        toolName: "Run mcp_coop-code_task_plan",
        payload: {
          steps: [
            { id: "1", title: "Inspect server", status: "in_progress" },
            { id: "2", title: "Run tests", status: "pending" },
          ],
        },
        ordinal: 6,
      });
      assert.isFalse(regressing.some((stored) => stored.event.type === "plan.updated"));

      const records = yield* projections.getThreadRecords(threadId, ["plans"]);
      const todoPlan = records.plans.find((plan) => plan.kind === "todo_list");
      assert.deepEqual(
        todoPlan?.kind === "todo_list"
          ? todoPlan.steps.map(({ id, text, status }) => ({ id, text, status }))
          : [],
        [
          { id: "1", text: "Inspect server", status: "completed" },
          { id: "2", text: "Run tests", status: "running" },
        ],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "normalizes coop_tool_call task_plan, filters cancelled TodoWrite items, and deduplicates same-run plan.updated without doubling",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const allocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      const threadId = threadEvent.threadId;
      const runId = RunId.make("run:plan-channels");
      const rootNodeId = NodeId.make("node:plan-channels-root");
      yield* sink.write({ events: [threadEvent] });
      const providerSessionId = yield* allocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      const ingestTool = (input: {
        readonly id: string;
        readonly runId?: RunId;
        readonly toolName: string;
        readonly payload: unknown;
        readonly ordinal: number;
      }) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId,
          runId: input.runId ?? runId,
          nodeId: rootNodeId,
          event: {
            type: "turn_item.updated",
            driver: CODEX_DRIVER,
            turnItem: {
              id: TurnItemId.make(input.id),
              threadId,
              runId: input.runId ?? runId,
              nodeId: rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: input.ordinal,
              type: "dynamic_tool",
              status: "completed",
              title: input.toolName,
              toolName: input.toolName,
              input: input.payload,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        });

      const fromGateway = yield* ingestTool({
        id: "item-gateway-plan",
        toolName: "Run mcp__coop-code__coop_tool_call",
        payload: {
          tool: "mcp__coop-code__task_plan",
          args: JSON.stringify({
            steps: [
              { id: "1", title: "Read files", status: "completed" },
              { id: "2", title: "Edit ingestor", status: "in_progress" },
              { id: "3", title: "Patch ACP", status: "pending" },
              { id: "4", title: "Add tests", status: "pending" },
            ],
          }),
        },
        ordinal: 1,
      });
      assert.isTrue(fromGateway.some((stored) => stored.event.type === "plan.updated"));

      const fromTodoWrite = yield* ingestTool({
        id: "item-todowrite-cancelled",
        toolName: "TodoWrite",
        payload: {
          todos: [
            { id: "t1", content: "Read files", status: "completed" },
            { id: "t2", content: "Edit ingestor", status: "completed" },
            { id: "t3", content: "Patch ACP", status: "in_progress" },
            { id: "t4", content: "Obsolete step", status: "cancelled" },
            { id: "t5", content: "Add tests", status: "pending" },
          ],
        },
        ordinal: 2,
      });
      assert.isTrue(fromTodoWrite.some((stored) => stored.event.type === "plan.updated"));

      const recordsAfterTodo = yield* projections.getThreadRecords(threadId, ["plans"]);
      const syncedPlan = recordsAfterTodo.plans.find(
        (plan) => plan.kind === "todo_list" && plan.runId === runId,
      );
      assert.equal(syncedPlan?.kind, "todo_list");
      if (syncedPlan?.kind === "todo_list") {
        assert.equal(syncedPlan.steps.length, 4);
        assert.deepEqual(
          syncedPlan.steps.map(({ text, status }) => ({ text, status })),
          [
            { text: "Read files", status: "completed" },
            { text: "Edit ingestor", status: "completed" },
            { text: "Patch ACP", status: "running" },
            { text: "Add tests", status: "pending" },
          ],
        );
      }

      const emptyCancelledRun = RunId.make("run:plan-all-cancelled");
      const allCancelled = yield* ingestTool({
        id: "item-todowrite-all-cancelled",
        runId: emptyCancelledRun,
        toolName: "TodoWrite",
        payload: { todos: [{ id: "c1", content: "Dropped work", status: "canceled" }] },
        ordinal: 3,
      });
      assert.isFalse(allCancelled.some((stored) => stored.event.type === "plan.updated"));

      const directPlanId = PlanId.make("plan:direct-dedup");
      const directRunId = RunId.make("run:direct-dedup");
      const ingestDirectPlan = (
        steps: ReadonlyArray<{
          readonly id: string;
          readonly text: string;
          readonly status: "pending" | "running" | "completed";
        }>,
      ) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId,
          runId: directRunId,
          nodeId: rootNodeId,
          event: {
            type: "plan.updated",
            driver: CODEX_DRIVER,
            plan: {
              id: directPlanId,
              threadId,
              runId: directRunId,
              nodeId: rootNodeId,
              kind: "todo_list",
              status: "active",
              steps: [...steps],
            },
          },
        });

      const firstDirect = yield* ingestDirectPlan([
        { id: "p1", text: "Step A", status: "completed" },
        { id: "p2", text: "Step B", status: "running" },
      ]);
      assert.equal(firstDirect.length, 1);

      const duplicateDirect = yield* ingestDirectPlan([
        { id: "reindexed-1", text: " Step A ", status: "completed" },
        { id: "reindexed-2", text: "Step B", status: "running" },
      ]);
      assert.isEmpty(duplicateDirect);

      const updatedDirect = yield* ingestDirectPlan([
        { id: "reindexed-1", text: "Step A", status: "completed" },
        { id: "reindexed-2", text: "Step B", status: "completed" },
      ]);
      assert.equal(updatedDirect.length, 1);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "unwraps coop_tool_call gateway items transparently including incremental ACP updates",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      const threadId = threadEvent.threadId;
      const runId = RunId.make("run:coop-gateway-unwrap");
      const nodeId = NodeId.make("node:coop-gateway-unwrap");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      yield* eventSink.write({ events: [threadEvent] });

      const baseItem = {
        threadId,
        runId,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        type: "dynamic_tool" as const,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };

      const streamingItemId = TurnItemId.make("item:gateway-acp-open");
      // Early ACP frame arrives before tool args are populated; must not crash.
      yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId,
        runId,
        nodeId,
        event: {
          type: "turn_item.updated",
          driver: CODEX_DRIVER,
          turnItem: {
            ...baseItem,
            id: streamingItemId,
            ordinal: 1,
            status: "running",
            title: "mcp__coop-code__coop_tool_call",
            toolName: "mcp__coop-code__coop_tool_call",
            input: {},
          },
        },
      });
      const earlyProjection = yield* projections.getThreadProjection(threadId);
      const earlyItem = earlyProjection.turnItems.find((item) => item.id === streamingItemId);
      assert.equal(
        earlyItem?.type === "dynamic_tool" ? earlyItem.toolName : null,
        "mcp__coop-code__coop_tool_call",
      );

      // Follow-up ACP update completes args; item transparently unwraps to preview_open.
      yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId,
        runId,
        nodeId,
        event: {
          type: "turn_item.updated",
          driver: CODEX_DRIVER,
          turnItem: {
            ...baseItem,
            id: streamingItemId,
            ordinal: 1,
            status: "completed",
            title: "mcp__coop-code__coop_tool_call",
            toolName: "mcp__coop-code__coop_tool_call",
            input: { tool: "preview_open", args: { url: "http://localhost:3000" } },
            completedAt: now,
          },
        },
      });

      const snapshotItemId = TurnItemId.make("item:gateway-snapshot");
      yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId,
        runId,
        nodeId,
        event: {
          type: "turn_item.updated",
          driver: CODEX_DRIVER,
          turnItem: {
            ...baseItem,
            id: snapshotItemId,
            ordinal: 2,
            status: "completed",
            title: "coop-code.coop_tool_call",
            toolName: "coop-code.coop_tool_call",
            input: { tool: "preview_snapshot", args: { fullPage: true } },
            completedAt: now,
          },
        },
      });

      const projection = yield* projections.getThreadProjection(threadId);
      const opened = projection.turnItems.find((item) => item.id === streamingItemId);
      const snapped = projection.turnItems.find((item) => item.id === snapshotItemId);
      assert.equal(opened?.type, "dynamic_tool");
      if (opened?.type === "dynamic_tool") {
        assert.equal(opened.toolName, "preview_open");
        assert.deepEqual(opened.input, { url: "http://localhost:3000" });
        assert.equal(opened.title, "Open a page in the preview browser");
      }
      assert.equal(snapped?.type, "dynamic_tool");
      if (snapped?.type === "dynamic_tool") {
        assert.equal(snapped.toolName, "preview_snapshot");
        assert.deepEqual(snapped.input, { fullPage: true });
        assert.equal(snapped.title, "Snapshot the preview page");
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect("drops a late provider acceptance after a committed user decline", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const allocator = yield* IdAllocator.IdAllocatorV2;
    const created = yield* threadCreatedEvent(now);
    const { threadId } = created;
    const providerSessionId = yield* allocator.allocate.providerSession({
      providerInstanceId: modelSelection.instanceId,
      threadId,
    });
    const request = {
      id: RuntimeRequestId.make("manual-decline"),
      nodeId: NodeId.make("approval"),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "command",
      status: "resolved",
      responseCapability: { type: "live", providerSessionId, supportsFeedback: true },
      createdAt: now,
      resolvedAt: now,
    } as const;
    const winner = {
      ...request,
      decision: "decline",
      resolvedBy: "user",
      feedback: "Keep the file",
      resolutionReason: "User declined",
    } as const;
    yield* sink.write({ events: [created] });
    const accept = ingestor.ingestNormalized({
      providerSessionId,
      providerInstanceId: modelSelection.instanceId,
      threadId,
      nodeId: request.nodeId,
      event: {
        type: "runtime_request.updated",
        driver: CODEX_DRIVER,
        threadId,
        runtimeRequest: { ...request, decision: "accept" },
      },
    });
    const commands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const concurrent = yield* commands.withLock(
      threadId,
      Effect.gen(function* () {
        const response = yield* Effect.forkChild(accept, { startImmediately: true });
        yield* sink.write({
          events: [
            {
              id: yield* allocator.allocate.event({ threadId }),
              threadId,
              type: "runtime-request.updated",
              occurredAt: now,
              payload: winner,
            },
          ],
        });
        return response;
      }),
    );
    assert.deepEqual(yield* Fiber.join(concurrent), []);
    assert.deepEqual(yield* accept, []);
    assert.deepEqual(yield* projections.getRuntimeRequest(threadId, request.id), winner);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "unwraps coop_tool_call in read-only guard when evaluating pending runtime_request.updated",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const baseThreadEvent = yield* threadCreatedEvent(now);
      if (baseThreadEvent.type !== "thread.created") {
        throw new Error("Expected thread.created event");
      }
      const threadId = baseThreadEvent.threadId;
      const runId = RunId.make("run:coop-gateway-ro");
      const readNodeId = NodeId.make("node:coop-gateway-ro:read");
      const writeNodeId = NodeId.make("node:coop-gateway-ro:write");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const makeRawGatewayItem = (id: string, nodeId: NodeId, ordinal: number, input: unknown) =>
        ({
          id: TurnItemId.make(id),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          type: "dynamic_tool",
          status: "running",
          title: "mcp__coop-code__coop_tool_call",
          toolName: "mcp__coop-code__coop_tool_call",
          input,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        }) satisfies OrchestrationV2TurnItem;

      yield* eventSink.write({
        events: [
          {
            ...baseThreadEvent,
            payload: { ...baseThreadEvent.payload, tags: [THREAD_TAG_READ_ONLY] },
          },
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "turn-item.updated",
            threadId,
            runId,
            nodeId: readNodeId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: makeRawGatewayItem("item:ro-read", readNodeId, 1, {
              tool: "read_file",
              args: { path: "README.md" },
            }),
          },
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "turn-item.updated",
            threadId,
            runId,
            nodeId: writeNodeId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: makeRawGatewayItem("item:ro-write", writeNodeId, 2, {
              tool: "preview_open",
              args: { url: "http://localhost:3000" },
            }),
          },
        ],
      });

      const readReqId = RuntimeRequestId.make("req:ro-read");
      const writeReqId = RuntimeRequestId.make("req:ro-write");
      const ingestRequest = (id: RuntimeRequestId, nodeId: NodeId) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId,
          runId,
          nodeId,
          event: {
            type: "runtime_request.updated",
            driver: CODEX_DRIVER,
            threadId,
            runtimeRequest: {
              id,
              nodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "dynamic_tool_call",
              status: "pending",
              responseCapability: { type: "live", providerSessionId, supportsFeedback: true },
              createdAt: now,
              resolvedAt: null,
            },
          },
        });

      yield* ingestRequest(readReqId, readNodeId);
      yield* ingestRequest(writeReqId, writeNodeId);

      const projection = yield* projections.getThreadProjection(threadId);
      const readReq = projection.runtimeRequests.find((req) => req.id === readReqId);
      const writeReq = projection.runtimeRequests.find((req) => req.id === writeReqId);
      assert.equal(readReq?.status, "pending");
      assert.equal(writeReq?.status, "resolved");
      assert.equal(writeReq?.decision, "decline");
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "downgrades benign Claude CLI classifier announcements to info while preserving real error notices",
  () =>
    Effect.gen(function* () {
      assert.isTrue(
        ProviderEventIngestor.isBenignProviderAnnouncement(
          "We are changing auto mode to no longer charge for classifier requests in Claude Code.",
        ),
      );
      assert.isFalse(
        ProviderEventIngestor.isBenignProviderAnnouncement(
          "Unauthorized: invalid API key (401) while checking billing change.",
        ),
      );
      assert.isFalse(
        ProviderEventIngestor.isBenignProviderAnnouncement(
          "Rate limit exceeded (429): quota exhausted.",
        ),
      );
      assert.isFalse(
        ProviderEventIngestor.isBenignProviderAnnouncement(
          "Claude CLI crashed and exited with code 1.",
        ),
      );

      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const baseThreadEvent = yield* threadCreatedEvent(now);
      if (baseThreadEvent.type !== "thread.created") {
        throw new Error("Expected thread.created event");
      }
      const threadId = baseThreadEvent.threadId;
      const runId = RunId.make("run:notice-filter");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      yield* eventSink.write({ events: [baseThreadEvent] });

      const ingestNotice = (
        id: string,
        ordinal: number,
        message: string,
        level: "warning" | "error",
      ) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId,
          runId,
          event: {
            type: "turn_item.updated",
            driver: CODEX_DRIVER,
            turnItem: {
              id: TurnItemId.make(id),
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              type: "system_notice",
              status: "completed",
              title: null,
              message,
              level,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        });

      yield* ingestNotice(
        "item:notice-benign",
        1,
        "We're changing auto mode to no longer charge for classifier requests.",
        "warning",
      );
      yield* ingestNotice("item:notice-auth", 2, "Unauthorized: invalid API key (401).", "error");
      yield* ingestNotice("item:notice-quota", 3, "Quota exhausted (429 rate limit).", "warning");
      yield* ingestNotice("item:notice-crash", 4, "CLI process exited with code 1.", "error");

      const projection = yield* projections.getThreadProjection(threadId);
      const byId = (id: string) =>
        projection.turnItems.find((item) => item.id === TurnItemId.make(id));
      const benign = byId("item:notice-benign");
      const auth = byId("item:notice-auth");
      const quota = byId("item:notice-quota");
      const crash = byId("item:notice-crash");
      assert.equal(benign?.type === "system_notice" ? benign.level : undefined, "info");
      assert.equal(auth?.type === "system_notice" ? auth.level : undefined, "error");
      assert.equal(quota?.type === "system_notice" ? quota.level : undefined, "warning");
      assert.equal(crash?.type === "system_notice" ? crash.level : undefined, "error");
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "declines read-only attachment directory and unapproved file access while permitting allowlisted attachment",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const eventSink = yield* EventSink.EventSinkV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;

      yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
      const allowedId = "parent-11111111-1111-4111-8111-111111111111-png";
      const otherId = "other-22222222-2222-4222-8222-222222222222-png";
      const allowedPath = path.join(config.attachmentsDir, `${allowedId}.png`);
      const otherPath = path.join(config.attachmentsDir, `${otherId}.png`);
      yield* fs.writeFileString(allowedPath, "allowed-png");
      yield* fs.writeFileString(otherPath, "secret-png");

      const baseThreadEvent = yield* threadCreatedEvent(now);
      if (baseThreadEvent.type !== "thread.created") {
        throw new Error("Expected thread.created event");
      }
      const threadId = baseThreadEvent.threadId;
      const runId = RunId.make("run:ro-att");
      const allowNode = NodeId.make("node:ro-att:allow");
      const otherNode = NodeId.make("node:ro-att:other");
      const dirNode = NodeId.make("node:ro-att:dir");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const makeReadTool = (
        id: string,
        nodeId: NodeId,
        ordinal: number,
        toolName: string,
        input: unknown,
      ) =>
        ({
          id: TurnItemId.make(id),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          type: "dynamic_tool",
          status: "running",
          title: toolName,
          toolName,
          input,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        }) satisfies OrchestrationV2TurnItem;

      yield* eventSink.write({
        events: [
          {
            ...baseThreadEvent,
            payload: {
              ...baseThreadEvent.payload,
              tags: [THREAD_TAG_READ_ONLY, formatDelegatedAttachmentIdThreadTag(allowedId)],
            },
          },
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "turn-item.updated",
            threadId,
            runId,
            nodeId: allowNode,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: makeReadTool("item:att-allow", allowNode, 1, "read_file", {
              path: allowedPath,
            }),
          },
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "turn-item.updated",
            threadId,
            runId,
            nodeId: otherNode,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: makeReadTool("item:att-other", otherNode, 2, "read_file", { path: otherPath }),
          },
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "turn-item.updated",
            threadId,
            runId,
            nodeId: dirNode,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: makeReadTool("item:att-dir", dirNode, 3, "glob", {
              path: config.attachmentsDir,
            }),
          },
        ],
      });

      const ingestReq = (id: RuntimeRequestId, nodeId: NodeId) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId,
          runId,
          nodeId,
          event: {
            type: "runtime_request.updated",
            driver: CODEX_DRIVER,
            threadId,
            runtimeRequest: {
              id,
              nodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "dynamic_tool_call",
              status: "pending",
              responseCapability: { type: "live", providerSessionId, supportsFeedback: true },
              createdAt: now,
              resolvedAt: null,
            },
          },
        });

      const allowReqId = RuntimeRequestId.make("req:att-allow");
      const otherReqId = RuntimeRequestId.make("req:att-other");
      const dirReqId = RuntimeRequestId.make("req:att-dir");
      yield* ingestReq(allowReqId, allowNode);
      yield* ingestReq(otherReqId, otherNode);
      yield* ingestReq(dirReqId, dirNode);

      const projection = yield* projections.getThreadProjection(threadId);
      const byReq = (id: RuntimeRequestId) => projection.runtimeRequests.find((r) => r.id === id);
      assert.equal(byReq(allowReqId)?.status, "pending");
      assert.equal(byReq(otherReqId)?.status, "resolved");
      assert.equal(byReq(otherReqId)?.decision, "decline");
      assert.equal(byReq(dirReqId)?.status, "resolved");
      assert.equal(byReq(dirReqId)?.decision, "decline");
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "ingestor-ro-att-" }).pipe(
          Layer.provideMerge(layerTest),
        ),
      ),
    ),
);

it.effect(
  "handles update_steps skipped clearing as active and guards failed step rank and durations",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const allocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      const threadId = threadEvent.threadId;
      const runId = RunId.make("run:update-steps-failed");
      const rootNodeId = NodeId.make("node:update-steps-failed");
      yield* sink.write({ events: [threadEvent] });
      const providerSessionId = yield* allocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      const ingestTool = (id: string, toolName: string, payload: unknown, ordinal: number) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId,
          runId,
          nodeId: rootNodeId,
          event: {
            type: "turn_item.updated",
            driver: CODEX_DRIVER,
            turnItem: {
              id: TurnItemId.make(id),
              threadId,
              runId,
              nodeId: rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              type: "dynamic_tool",
              status: "completed",
              title: toolName,
              toolName,
              input: payload,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        });

      yield* ingestTool(
        "item:us-1",
        "update_steps",
        {
          steps: [
            { title: "Step 1", status: "done" },
            { title: "Skipped step", status: "skipped" },
            { title: "Step 2", status: "in_progress" },
          ],
        },
        1,
      );
      yield* TestClock.adjust("5 seconds");
      yield* ingestTool(
        "item:us-2",
        "task_plan",
        {
          mode: "replace",
          steps: [
            { id: "1", title: "Step 1", status: "completed" },
            { id: "3", title: "Step 2", status: "failed" },
          ],
        },
        2,
      );
      const afterFailed = yield* projections.getThreadRecords(threadId, ["plans"]);
      const failedPlan = afterFailed.plans.find((p) => p.kind === "todo_list" && p.runId === runId);
      assert.equal(failedPlan?.kind, "todo_list");
      if (failedPlan?.kind === "todo_list") {
        assert.equal(failedPlan.status, "active");
        assert.equal(failedPlan.steps[1]?.status, "failed");
        assert.equal(failedPlan.steps[1]?.durationMs, 5000);
      }

      const regressed = yield* ingestTool(
        "item:us-regress",
        "task_plan",
        {
          mode: "replace",
          steps: [
            { id: "1", title: "Step 1", status: "completed" },
            { id: "3", title: "Step 2", status: "pending" },
          ],
        },
        3,
      );
      assert.isFalse(regressed.some((stored) => stored.event.type === "plan.updated"));

      yield* ingestTool(
        "item:us-all-skipped",
        "update_steps",
        { steps: [{ title: "Drop all", status: "skipped" }] },
        4,
      );
      const afterCleared = yield* projections.getThreadRecords(threadId, ["plans", "turnItems"]);
      const clearedPlan = afterCleared.plans.find(
        (p) => p.kind === "todo_list" && p.runId === runId,
      );
      assert.equal(clearedPlan?.status, "active");
      assert.deepEqual(clearedPlan?.kind === "todo_list" ? clearedPlan.steps : null, []);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "synthesizes cross-run task_plan merge onto prior unfinished plan and isolates freshContext",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const allocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      const threadId = threadEvent.threadId;
      yield* sink.write({ events: [threadEvent] });
      const providerSessionId = yield* allocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      const writeRun = (ordinal: number, overrides: Partial<OrchestrationV2Run> = {}) =>
        Effect.gen(function* () {
          const id = RunId.make(`run:ingestor-merge-${ordinal}`);
          const rootNodeId = NodeId.make(`node:ingestor-merge-${ordinal}`);
          yield* sink.write({
            events: [
              {
                id: yield* allocator.allocate.event({ threadId }),
                type: "run.updated",
                threadId,
                runId: id,
                nodeId: rootNodeId,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  id,
                  threadId,
                  ordinal,
                  providerInstanceId: modelSelection.instanceId,
                  modelSelection,
                  providerThreadId: null,
                  userMessageId: MessageId.make(`msg:im-${ordinal}`),
                  rootNodeId,
                  activeAttemptId: null,
                  status: "completed",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: now,
                  checkpointId: null,
                  contextHandoffId: null,
                  ...overrides,
                },
              },
            ],
          });
        });

      const ingestTaskPlan = (runId: RunId, id: string, input: unknown, ordinal: number) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId,
          runId,
          nodeId: NodeId.make(`node:${runId}`),
          event: {
            type: "turn_item.updated",
            driver: CODEX_DRIVER,
            turnItem: {
              id: TurnItemId.make(id),
              threadId,
              runId,
              nodeId: NodeId.make(`node:${runId}`),
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              type: "dynamic_tool",
              status: "completed",
              title: "task_plan",
              toolName: "task_plan",
              input,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        });

      const run1 = RunId.make("run:ingestor-merge-1");
      const run2 = RunId.make("run:ingestor-merge-2");
      const run3 = RunId.make("run:ingestor-merge-3");
      yield* writeRun(1);
      yield* ingestTaskPlan(
        run1,
        "item:im-1",
        {
          mode: "replace",
          steps: [
            { id: "1", title: "Read", status: "completed" },
            { id: "2", title: "Patch", status: "in_progress" },
          ],
        },
        1,
      );

      yield* writeRun(2, { status: "running", completedAt: null });
      yield* ingestTaskPlan(
        run2,
        "item:im-2",
        {
          mode: "merge",
          steps: [{ id: "2", title: "Patch", status: "completed" }],
        },
        1,
      );

      const afterRun2 = yield* projections.getThreadRecords(threadId, ["plans"]);
      const plan1 = afterRun2.plans.find((p) => p.kind === "todo_list" && p.runId === run1);
      const plan2 = afterRun2.plans.find((p) => p.kind === "todo_list" && p.runId === run2);
      assert.isDefined(plan1);
      assert.isDefined(plan2);
      assert.notEqual(plan1?.id, plan2?.id);
      assert.equal(plan1?.status, "active");
      assert.equal(plan2?.status, "completed");
      assert.deepEqual(
        plan2?.kind === "todo_list" ? plan2.steps.map(({ id, status }) => ({ id, status })) : [],
        [
          { id: "1", status: "completed" },
          { id: "2", status: "completed" },
        ],
      );

      yield* writeRun(2, { status: "completed" });
      yield* writeRun(3, { status: "running", freshContext: true, completedAt: null });
      yield* ingestTaskPlan(
        run3,
        "item:im-3",
        {
          mode: "merge",
          steps: [{ id: "1", title: "Fresh", status: "in_progress" }],
        },
        1,
      );
      const afterRun3 = yield* projections.getThreadRecords(threadId, ["plans"]);
      const plan3 = afterRun3.plans.find((p) => p.kind === "todo_list" && p.runId === run3);
      assert.deepEqual(
        plan3?.kind === "todo_list"
          ? plan3.steps.map(({ text, status }) => ({ text, status }))
          : [],
        [{ text: "Fresh", status: "running" }],
      );
    }).pipe(Effect.provide(layerTest)),
);
