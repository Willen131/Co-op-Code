import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  THREAD_TAG_READ_ONLY,
  ThreadId,
  TurnItemId,
} from "@coop-code/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as ProviderAdapter from "@coop-code/provider-core/server/ProviderAdapter";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };

function makeTestLayer(options: {
  readonly name: string;
  readonly cwd: string;
  readonly onStartTurn?: (
    turn: ProviderAdapter.ProviderAdapterV2TurnInput,
    now: DateTime.Utc,
    emit: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  readonly onInterruptTurn?: (
    input: ProviderAdapter.ProviderAdapterV2InterruptInput,
  ) => Effect.Effect<void>;
  readonly runEffectWorker?: boolean;
  readonly runContinuationWorker?: boolean;
}) {
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
          Queue.offer(events, event).pipe(Effect.asVoid);
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: options.cwd,
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:codex:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              const startedAt = yield* DateTime.now;
              yield* emit({
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: { driver, nativeId: `turn:${turn.attemptId}`, strength: "strong" },
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt,
                  completedAt: null,
                },
              });
              if (options.onStartTurn !== undefined) {
                yield* options.onStartTurn(turn, startedAt, emit);
              }
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: (interrupt) =>
            options.onInterruptTurn === undefined
              ? Effect.void
              : options.onInterruptTurn(interrupt),
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  const databaseLayer = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    databaseLayer,
    ProjectionStore.layer.pipe(Layer.provide(databaseLayer)),
    ProviderReplayHarness.layerWithRegistry(
      { name: options.name },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer,
        runEffectWorker: options.runEffectWorker ?? false,
        runContinuationWorker: options.runContinuationWorker ?? false,
      },
    ),
  );
}

it.effect(
  "concurrently completes 3 read-only delegated child presets sharing main cwd and wakes parent",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "coop-readonly-concurrent-" });
      const parentThreadId = ThreadId.make("thread:readonly-parent");
      const parentTurnReady = yield* Deferred.make<{
        readonly emit: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<void>;
        readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
      }>();
      const layer = makeTestLayer({
        name: "readonly-concurrent-presets",
        cwd,
        runContinuationWorker: true,
        onStartTurn: (turn, startedAt, emit) =>
          Effect.gen(function* () {
            if (turn.threadId === parentThreadId && turn.runOrdinal === 1) {
              yield* Deferred.succeed(parentTurnReady, { emit, turn });
              return;
            }
            const turnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
            yield* emit({
              type: "message.updated",
              driver,
              message: {
                id: MessageId.make(`assistant:${turn.attemptId}`),
                threadId: turn.threadId,
                runId: turn.runId,
                nodeId: turn.rootNodeId,
                role: "assistant",
                text: `Read-only result for ${turn.threadId}`,
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: startedAt,
                updatedAt: startedAt,
              },
            });
            yield* emit({
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: turnId,
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: { driver, nativeId: `turn:${turn.attemptId}`, strength: "strong" },
                ordinal: turn.providerTurnOrdinal,
                status: "completed",
                startedAt,
                completedAt: startedAt,
              },
            });
            yield* emit({
              type: "turn.terminal",
              driver,
              providerThreadId: turn.providerThread.id,
              providerTurnId: turnId,
              runOrdinal: turn.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
          }),
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-parent"),
          threadId: parentThreadId,
          projectId: ProjectId.make("project:readonly-concurrent"),
          title: "Parent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("parent-msg-1"),
          threadId: parentThreadId,
          messageId: MessageId.make("msg:parent-1"),
          text: "Delegate 3 read-only reviews",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.runOnce();
        const { emit: emitParent, turn: parentTurn } = yield* Deferred.await(parentTurnReady);
        const parentProj = yield* orchestrator.getThreadProjection(parentThreadId);
        const parentRun = parentProj.runs[0]!;
        for (const idx of [1, 2, 3]) {
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make(`delegate-ro-${idx}`),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: `Read-only audit #${idx}`,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
          });
        }
        const withChildren = yield* orchestrator.getThreadProjection(parentThreadId);
        const childThreadIds = withChildren.subagents.map((task) => task.childThreadId!);
        assert.equal(childThreadIds.length, 3);
        for (const [idx, childId] of childThreadIds.entries()) {
          yield* orchestrator.dispatch({
            type: "thread.tag.set",
            commandId: CommandId.make(`tag-ro-${idx}`),
            threadId: childId,
            tag: THREAD_TAG_READ_ONLY,
            tagged: true,
          });
        }
        const childrenWaiting = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              childThreadIds.includes(event.threadId) &&
              event.payload.status === "waiting",
          ),
          Stream.take(3),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const parentWakeSeen = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.created" &&
              event.threadId === parentThreadId &&
              event.payload.ordinal === 2,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const now = yield* DateTime.now;
        const parentTurnId = ProviderTurnId.make(`provider-turn:${parentTurn.attemptId}`);
        yield* emitParent({
          type: "provider_turn.updated",
          driver,
          providerTurn: {
            id: parentTurnId,
            providerThreadId: parentTurn.providerThread.id,
            nodeId: parentTurn.rootNodeId,
            runAttemptId: parentTurn.attemptId,
            nativeTurnRef: { driver, nativeId: `turn:${parentTurn.attemptId}`, strength: "strong" },
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        });
        yield* emitParent({
          type: "turn.terminal",
          driver,
          providerThreadId: parentTurn.providerThread.id,
          providerTurnId: parentTurnId,
          runOrdinal: 1,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Effect.all(
          Array.from({ length: 4 }, () => worker.runOnce()),
          { concurrency: "unbounded" },
        );
        yield* Fiber.join(childrenWaiting);
        yield* Effect.all(
          Array.from({ length: 4 }, () => worker.runOnce()),
          { concurrency: "unbounded" },
        );
        yield* worker.drain();
        yield* Fiber.join(parentWakeSeen);

        for (const childId of childThreadIds) {
          const child = yield* orchestrator.getThreadProjection(childId);
          assert.equal(child.thread.worktreePath, cwd);
          assert.equal(child.runs[0]?.status, "completed");
          assert.isNotNull(child.runs[0]?.completedAt);
          assert.equal(child.nodes[0]?.status, "completed");
          assert.isNotNull(child.nodes[0]?.completedAt);
          assert.equal(child.checkpoints.length, 0);
        }
        const finalParent = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.deepEqual(
          finalParent.subagents.map((task) => task.status),
          ["completed", "completed", "completed"],
        );
        assert.isTrue(finalParent.runs.length >= 2);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["thread.stop", "run.interrupt"] as const)(
  "%s settles a run stuck in waiting immediately with completedAt and cancels checkpoint capture",
  (stopCommand) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "coop-stop-waiting-" });
      const threadId = ThreadId.make(`thread:stop-waiting:${stopCommand}`);
      const layer = makeTestLayer({
        name: `stop-waiting-${stopCommand}`,
        cwd,
        onStartTurn: (turn, startedAt, emit) =>
          Effect.gen(function* () {
            const turnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
            yield* emit({
              type: "message.updated",
              driver,
              message: {
                id: MessageId.make(`assistant:${turn.attemptId}`),
                threadId: turn.threadId,
                runId: turn.runId,
                nodeId: turn.rootNodeId,
                role: "assistant",
                text: "Saved reply before finalization stuck",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: startedAt,
                updatedAt: startedAt,
              },
            });
            yield* emit({
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: turnId,
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: { driver, nativeId: `turn:${turn.attemptId}`, strength: "strong" },
                ordinal: 1,
                status: "completed",
                startedAt,
                completedAt: startedAt,
              },
            });
            yield* emit({
              type: "turn.terminal",
              driver,
              providerThreadId: turn.providerThread.id,
              providerTurnId: turnId,
              runOrdinal: 1,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
          }),
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-waiting"),
          threadId,
          projectId: ProjectId.make("project:stop-waiting"),
          title: "Stop waiting",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const waiting = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.status === "waiting",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("msg-waiting"),
          threadId,
          messageId: MessageId.make("msg:waiting"),
          text: "Reply and wait",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.runOnce();
        yield* Fiber.join(waiting);

        const beforeStop = yield* orchestrator.getThreadProjection(threadId);
        const run = beforeStop.runs[0]!;
        assert.equal(run.status, "waiting");
        assert.isNull(run.completedAt);

        if (stopCommand === "thread.stop") {
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop-waiting"),
            threadId,
          });
        } else {
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("interrupt-waiting"),
            threadId,
            runId: run.id,
          });
        }

        const afterStop = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(afterStop.runs[0]?.status, "interrupted");
        assert.isNotNull(afterStop.runs[0]?.completedAt);
        assert.equal(afterStop.nodes[0]?.status, "interrupted");
        assert.isNotNull(afterStop.nodes[0]?.completedAt);
        const checkpointEffects = yield* outbox.listByCommandId(
          CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
        );
        assert.isTrue(checkpointEffects.every((effect) => effect.status === "cancelled"));
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "force-settles a stopped run with a blocked stream within the 3-second grace period",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "coop-stop-grace-" });
      const threadId = ThreadId.make("thread:stop-blocked-stream");
      const interruptEntered = yield* Deferred.make<void>();
      const layer = makeTestLayer({
        name: "stop-blocked-stream",
        cwd,
        onInterruptTurn: () =>
          Deferred.succeed(interruptEntered, undefined).pipe(Effect.andThen(Effect.never)),
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-blocked"),
          threadId,
          projectId: ProjectId.make("project:stop-blocked"),
          title: "Blocked stream",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const running = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === threadId &&
              event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("msg-blocked"),
          threadId,
          messageId: MessageId.make("msg:blocked"),
          text: "Run forever",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.runOnce();
        yield* Fiber.join(running);

        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-blocked"),
          threadId,
        });
        const draining = yield* Effect.forkChild(worker.drain());
        yield* Deferred.await(interruptEntered);
        yield* TestClock.adjust("3 seconds");
        yield* Fiber.join(draining);

        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(after.runs[0]?.status, "interrupted");
        assert.isNotNull(after.runs[0]?.completedAt);
        assert.equal(after.attempts[0]?.status, "interrupted");
        assert.isNotNull(after.attempts[0]?.completedAt);
        assert.equal(after.nodes[0]?.status, "interrupted");
        assert.isNotNull(after.nodes[0]?.completedAt);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "preserves checkpoint.capture and completes a waiting run whose providerTurn already finished when Stop interrupts lingering background work",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "coop-waiting-bg-stop-" });
      const threadId = ThreadId.make("thread:waiting-bg-stop");
      const layer = makeTestLayer({
        name: "waiting-bg-stop",
        cwd,
        onStartTurn: (turn, startedAt, emit) =>
          Effect.gen(function* () {
            const turnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
            yield* emit({
              type: "turn_item.updated",
              driver,
              turnItem: {
                id: TurnItemId.make(`item:bg-cmd:${turn.attemptId}`),
                threadId: turn.threadId,
                runId: turn.runId,
                nodeId: turn.rootNodeId,
                providerThreadId: turn.providerThread.id,
                providerTurnId: turnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "running",
                title: "Background server",
                input: "sleep 60",
                output: "",
                startedAt,
                completedAt: null,
                updatedAt: startedAt,
                type: "command_execution",
              },
            });
            yield* emit({
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: turnId,
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: { driver, nativeId: `turn:${turn.attemptId}`, strength: "strong" },
                ordinal: 1,
                status: "completed",
                startedAt,
                completedAt: startedAt,
              },
            });
            yield* emit({
              type: "turn.terminal",
              driver,
              providerThreadId: turn.providerThread.id,
              providerTurnId: turnId,
              runOrdinal: 1,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
          }),
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-waiting-bg"),
          threadId,
          projectId: ProjectId.make("project:waiting-bg"),
          title: "Waiting with background work",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const waiting = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.status === "waiting",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("msg-waiting-bg"),
          threadId,
          messageId: MessageId.make("msg:waiting-bg"),
          text: "Start background task",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.runOnce();
        yield* Fiber.join(waiting);

        const beforeStop = yield* orchestrator.getThreadProjection(threadId);
        const run = beforeStop.runs[0]!;
        assert.equal(run.status, "waiting");

        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("interrupt-waiting-bg"),
          threadId,
          runId: run.id,
        });
        yield* worker.drain();

        const afterStop = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(afterStop.runs[0]?.status, "completed");
        assert.isNotNull(afterStop.runs[0]?.completedAt);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("holds queued turns and workspace changes behind an unsettled checkpoint capture", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "coop-capture-barrier-" });
    const threadId = ThreadId.make("thread:capture-barrier");
    const layer = makeTestLayer({
      name: "capture-barrier",
      cwd,
      runEffectWorker: false,
      onStartTurn: (turn, _now, emit) =>
        emit({
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThread.id,
          providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
          runOrdinal: 1,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        }),
    });

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-capture-barrier"),
        threadId,
        projectId: ProjectId.make("project:capture-barrier"),
        title: "Capture barrier",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const waiting = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.threadId === threadId &&
            event.payload.status === "waiting",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("msg-capture-barrier-1"),
        threadId,
        messageId: MessageId.make("msg:capture-barrier:1"),
        text: "First turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* worker.runOnce();
      yield* Fiber.join(waiting);
      const afterFirst = yield* orchestrator.getThreadProjection(threadId);
      const firstRun = afterFirst.runs[0]!;
      assert.equal(firstRun.status, "waiting");

      const scopeId = afterFirst.checkpointScopes[0]!.id;
      const settledAt = firstRun.startedAt ?? firstRun.requestedAt;
      // Simulate a run that already settled to `completed` with checkpointId=null while capture is pending.
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* projections.apply({
        id: "event:capture-barrier:completed-before-capture" as never,
        type: "run.updated",
        threadId,
        runId: firstRun.id,
        providerInstanceId: firstRun.providerInstanceId,
        occurredAt: settledAt,
        payload: { ...firstRun, status: "completed", completedAt: settledAt, checkpointId: null },
      });
      yield* outbox.enqueue([
        {
          id: `effect:checkpoint.capture:${firstRun.id}`,
          commandId: CommandId.make(`command:effect:checkpoint.capture:${firstRun.id}`),
          threadId,
          request: { type: "checkpoint.capture", runId: firstRun.id, scopeId },
        },
      ]);

      // While capture is pending, settling the thread is rejected as if the run were still
      // waiting, and a new message queues instead of starting concurrently.
      const settleResult = yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make("settle-during-capture"),
          threadId,
        })
        .pipe(Effect.exit);
      assert.equal(settleResult._tag, "Failure");

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("msg-capture-barrier-2"),
        threadId,
        messageId: MessageId.make("msg:capture-barrier:2"),
        text: "Second turn during capture",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      const whileHeld = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(whileHeld.runs.length, 2);
      assert.equal(whileHeld.runs[1]?.status, "queued");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);
