import { assert, describe, it, vi } from "@effect/vitest";
import {
  EventId,
  formatMaxContextTokensThreadTag,
  formatMaxToolCallsThreadTag,
  formatMaxTurnsFallbackThreadTag,
  formatPresetThreadTag,
  formatRelayOriginBaseCommitThreadTag,
  NodeId,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  THREAD_TAG_RELAY_NEEDED,
  THREAD_TAG_TOOL_BUDGET_WRAP,
  ThreadId,
  TurnItemId,
} from "@coop-code/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PresetBudgetGuard from "./PresetBudgetGuardService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const NOW = DateTime.makeUnsafe("2026-12-06T08:00:00Z");
const PARENT_ID = ThreadId.make("thread:parent");
const CHILD_ID = ThreadId.make("thread:child");
const RUN_ID = RunId.make("run:child-1");
const ATTEMPT_ID = RunAttemptId.make("attempt:child-1");
const PROVIDER_THREAD_ID = ProviderThreadId.make("pthread:child-1");
const PROVIDER_SESSION_ID = ProviderSessionId.make("psession:child-1");
const PROVIDER_TURN_ID = ProviderTurnId.make("pturn:child-1");
const INSTANCE_ID = ProviderInstanceId.make("codex-default");

function makeProjection(options: {
  readonly tags: ReadonlyArray<string>;
  readonly usedTokens?: number;
  readonly completedTools: number;
  readonly turnItems?: ReadonlyArray<Record<string, unknown>>;
  readonly threadUsedTokens?: number;
}): OrchestrationV2ThreadProjection {
  return {
    thread: {
      id: CHILD_ID,
      lineage: {
        parentThreadId: PARENT_ID,
        rootThreadId: PARENT_ID,
        relationshipToParent: "subagent",
      },
      archivedAt: null,
      deletedAt: null,
      tags: [...options.tags],
    },
    runs: [
      {
        id: RUN_ID,
        ordinal: 1,
        status: "running",
        activeAttemptId: ATTEMPT_ID,
        providerThreadId: PROVIDER_THREAD_ID,
        providerInstanceId: INSTANCE_ID,
      },
    ],
    providerThreads: [
      {
        id: PROVIDER_THREAD_ID,
        providerSessionId: PROVIDER_SESSION_ID,
        ...(options.threadUsedTokens === undefined
          ? {}
          : { contextUsage: { usedTokens: options.threadUsedTokens } }),
      },
    ],
    providerTurns: [
      {
        id: PROVIDER_TURN_ID,
        providerThreadId: PROVIDER_THREAD_ID,
        runAttemptId: ATTEMPT_ID,
        ordinal: 1,
        status: "running",
        ...(options.usedTokens === undefined
          ? {}
          : { tokenUsage: { usedTokens: options.usedTokens, updatedAt: "2026-12-06T08:00:00Z" } }),
      },
    ],
    turnItems:
      options.turnItems ??
      Array.from({ length: options.completedTools }, (_, idx) => ({
        id: TurnItemId.make(`item:tool-${idx + 1}`),
        nodeId: NodeId.make(`node:tool-${idx + 1}`),
        runId: RUN_ID,
        ordinal: idx + 1,
        type: "command_execution",
        status: "completed",
        input: `rg foo-${idx + 1}`,
      })),
    nodes: [],
  } as unknown as OrchestrationV2ThreadProjection;
}

const sampleEvent: OrchestrationV2DomainEvent = {
  id: EventId.make("event:pturn-1"),
  type: "provider-turn.updated",
  threadId: CHILD_ID,
  occurredAt: NOW,
  payload: {} as never,
};

describe("PresetBudgetGuardService", () => {
  it.effect(
    "ignores initial cache_read spikes before any substantive tool finishes, then steers once at 85% and interrupts at 100%",
    () =>
      Effect.gen(function* () {
        let currentProjection = makeProjection({
          tags: [formatMaxContextTokensThreadTag(100_000)],
          usedTokens: 96_000,
          completedTools: 0,
        });
        const dispatched: Array<OrchestrationV2ServerCommand> = [];
        const prepareProviderHandoff = vi.fn(() =>
          Effect.succeed({
            summaryText: "Completed A; remaining B.",
          } as OrchestrationV2ContextHandoff),
        );

        const subscribed = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const testLayer = PresetBudgetGuard.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.never.pipe(
                  Stream.onStart(Deferred.succeed(subscribed, undefined)),
                  Stream.ensuring(Deferred.succeed(released, undefined)),
                ),
                dispatch: (cmd) => {
                  dispatched.push(cmd);
                  return Effect.succeed({ sequence: 1, storedEvents: [] });
                },
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThread: () => Effect.succeed(currentProjection.thread as never),
                getThreadRecords: () => Effect.succeed(currentProjection as never),
              }),
              Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({ prepareProviderHandoff }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const guard = yield* PresetBudgetGuard.PresetBudgetGuardService;
          yield* Effect.scoped(guard.start().pipe(Effect.andThen(Deferred.await(subscribed))));
          assert.isTrue(yield* Deferred.isDone(released));

          // 0 completed tools: must NOT trigger despite 96% token usage.
          yield* guard.handle(sampleEvent);
          assert.equal(dispatched.length, 0);

          // 1 completed tool at 85%: idempotent soft steer + relay-needed tag.
          currentProjection = makeProjection({
            tags: [formatMaxContextTokensThreadTag(100_000)],
            usedTokens: 85_000,
            completedTools: 1,
          });
          yield* guard.handle(sampleEvent);
          yield* guard.handle(sampleEvent);
          const steers = dispatched.filter((cmd) => cmd.type === "message.dispatch");
          assert.equal(steers.length, 1);
          assert.equal(steers[0]?.dispatchMode.type, "steer_active");
          assert.isTrue(
            dispatched.some(
              (cmd) =>
                cmd.type === "thread.tag.set" && cmd.tag === THREAD_TAG_RELAY_NEEDED && cmd.tagged,
            ),
          );

          // 100% cap: dispatches run.interrupt + ContextHandoffService extraction + relay-needed tag.
          currentProjection = makeProjection({
            tags: [formatMaxContextTokensThreadTag(100_000)],
            usedTokens: 100_000,
            completedTools: 2,
          });
          yield* guard.handle(sampleEvent);
          const interrupts = dispatched.filter((cmd) => cmd.type === "run.interrupt");
          assert.equal(interrupts.length, 1);
          assert.equal(interrupts[0]?.runId, RUN_ID);
          assert.equal(prepareProviderHandoff.mock.calls.length, 1);
          const latestHandoff = yield* guard.getLatestHandoff(CHILD_ID);
          assert.equal(latestHandoff?.summaryText, "Completed A; remaining B.");

          // thread.deleted evicts cached handoff.
          yield* guard.handle({
            id: EventId.make("event:thread-deleted"),
            type: "thread.deleted",
            threadId: CHILD_ID,
            occurredAt: NOW,
            payload: currentProjection.thread as never,
          });
          assert.isUndefined(yield* guard.getLatestHandoff(CHILD_ID));
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect("falls back to maxTurnsFallback when token usage is unreported", () =>
    Effect.gen(function* () {
      let currentProjection = makeProjection({
        tags: [formatMaxTurnsFallbackThreadTag(5)],
        completedTools: 3,
      });
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      const testLayer = PresetBudgetGuard.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.empty,
              dispatch: (cmd) => {
                dispatched.push(cmd);
                return Effect.succeed({ sequence: 1, storedEvents: [] });
              },
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThread: () => Effect.succeed(currentProjection.thread as never),
              getThreadRecords: () => Effect.succeed(currentProjection as never),
            }),
            Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
              prepareProviderHandoff: () =>
                Effect.succeed({
                  summaryText: "Fallback summary",
                } as OrchestrationV2ContextHandoff),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const guard = yield* PresetBudgetGuard.PresetBudgetGuardService;
        yield* guard.handle(sampleEvent);
        assert.equal(dispatched.filter((c) => c.type === "message.dispatch").length, 1);

        currentProjection = makeProjection({
          tags: [formatMaxTurnsFallbackThreadTag(5)],
          completedTools: 5,
        });
        yield* guard.handle(sampleEvent);
        assert.equal(dispatched.filter((c) => c.type === "run.interrupt").length, 1);
      }).pipe(Effect.provide(testLayer));
    }),
  );

  it.effect("skips streaming text events and main threads without loading thread records", () =>
    Effect.gen(function* () {
      const getThread = vi.fn(() =>
        Effect.succeed({
          id: PARENT_ID,
          lineage: { parentThreadId: null, rootThreadId: PARENT_ID, relationshipToParent: null },
          archivedAt: null,
          deletedAt: null,
          tags: [],
        } as never),
      );
      const getThreadRecords = vi.fn(() => Effect.die("unexpected getThreadRecords"));
      const testLayer = PresetBudgetGuard.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.empty }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({ getThread, getThreadRecords }),
            Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const guard = yield* PresetBudgetGuard.PresetBudgetGuardService;
        yield* guard.handle({
          id: EventId.make("event:streaming-text"),
          type: "turn-item.updated",
          threadId: CHILD_ID,
          occurredAt: NOW,
          payload: { type: "assistant_message", status: "running" } as never,
        });
        assert.equal(getThread.mock.calls.length, 0);
        assert.equal(getThreadRecords.mock.calls.length, 0);

        yield* guard.handle({ ...sampleEvent, threadId: PARENT_ID });
        yield* guard.handle({ ...sampleEvent, threadId: PARENT_ID });
        assert.equal(getThread.mock.calls.length, 1);
        assert.equal(getThreadRecords.mock.calls.length, 0);
      }).pipe(Effect.provide(testLayer));
    }),
  );

  it.effect(
    "enforces 85% tool-step wrap-up and 100% hard interrupt even when tokens are below cap",
    () =>
      Effect.gen(function* () {
        const tags = [
          formatPresetThreadTag("researcher"),
          formatMaxContextTokensThreadTag(200_000),
          formatMaxToolCallsThreadTag(10),
          formatRelayOriginBaseCommitThreadTag("deadbeef1234"),
        ];
        let currentProjection = makeProjection({ tags, usedTokens: 15_000, completedTools: 9 });
        const dispatched: Array<OrchestrationV2ServerCommand> = [];
        const prepareProviderHandoff = vi.fn(
          (
            _input: Parameters<
              ContextHandoffService.ContextHandoffServiceV2["Service"]["prepareProviderHandoff"]
            >[0],
          ) => Effect.succeed({ summaryText: "Tool cap handoff" } as OrchestrationV2ContextHandoff),
        );
        const testLayer = PresetBudgetGuard.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.empty,
                dispatch: (cmd) => {
                  dispatched.push(cmd);
                  return Effect.succeed({ sequence: 1, storedEvents: [] });
                },
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThread: () => Effect.succeed(currentProjection.thread as never),
                getThreadRecords: () => Effect.succeed(currentProjection as never),
              }),
              Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({ prepareProviderHandoff }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const guard = yield* PresetBudgetGuard.PresetBudgetGuardService;
          yield* guard.handle(sampleEvent);
          assert.isTrue(
            dispatched.some(
              (cmd) =>
                cmd.type === "thread.tag.set" &&
                cmd.tag === THREAD_TAG_TOOL_BUDGET_WRAP &&
                cmd.tagged,
            ),
          );
          const steer = dispatched.find((cmd) => cmd.type === "message.dispatch");
          assert.include(steer?.text ?? "", "[BUDGET WRAP-UP]");

          currentProjection = makeProjection({ tags, usedTokens: 18_000, completedTools: 10 });
          yield* guard.handle(sampleEvent);
          const interrupt = dispatched.find((cmd) => cmd.type === "run.interrupt");
          assert.equal(interrupt?.reason, "Tool step budget hard limit reached.");
          assert.equal(
            prepareProviderHandoff.mock.calls[0]?.[0]?.relayOriginBaseCommit,
            "deadbeef1234",
          );
        }).pipe(Effect.provide(testLayer));
      }),
  );

  const runGuard = (
    projection: () => OrchestrationV2ThreadProjection,
    body: (
      guard: PresetBudgetGuard.PresetBudgetGuardServiceShape,
      dispatched: ReadonlyArray<OrchestrationV2ServerCommand>,
    ) => Effect.Effect<void>,
  ) => {
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const testLayer = PresetBudgetGuard.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.empty,
            dispatch: (cmd) => {
              dispatched.push(cmd);
              return Effect.succeed({ sequence: 1, storedEvents: [] });
            },
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: () => Effect.succeed(projection().thread as never),
            getThreadRecords: () => Effect.succeed(projection() as never),
          }),
          Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
            prepareProviderHandoff: () =>
              Effect.succeed({ summaryText: "handoff" } as OrchestrationV2ContextHandoff),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const guard = yield* PresetBudgetGuard.PresetBudgetGuardService;
      yield* body(guard, dispatched);
    }).pipe(Effect.provide(testLayer));
  };

  it.effect("ignores the provider thread's leftover usage until the new turn reports", () => {
    const projection = makeProjection({
      tags: [formatMaxContextTokensThreadTag(100_000), formatMaxTurnsFallbackThreadTag(15)],
      threadUsedTokens: 120_000,
      completedTools: 1,
    });
    return runGuard(
      () => projection,
      (guard, dispatched) =>
        Effect.gen(function* () {
          yield* guard.handle(sampleEvent);
          assert.deepEqual(dispatched, []);
        }),
    );
  });

  it.effect("sends the tool-step wrap-up even after the context wrap-up fired", () => {
    const tags = [formatMaxContextTokensThreadTag(100_000), formatMaxToolCallsThreadTag(10)];
    let projection = makeProjection({ tags, usedTokens: 86_000, completedTools: 2 });
    return runGuard(
      () => projection,
      (guard, dispatched) =>
        Effect.gen(function* () {
          yield* guard.handle(sampleEvent);
          projection = makeProjection({ tags, usedTokens: 87_000, completedTools: 9 });
          yield* guard.handle(sampleEvent);
          yield* guard.handle(sampleEvent);
          const steers = dispatched.flatMap((cmd) =>
            cmd.type === "message.dispatch" ? [cmd.text] : [],
          );
          assert.equal(steers.length, 2);
          assert.include(steers[0], "Context budget");
          assert.include(steers[1], "Tool step budget");
          const relayTags = dispatched.filter(
            (cmd) => cmd.type === "thread.tag.set" && cmd.tag === THREAD_TAG_RELAY_NEEDED,
          );
          assert.equal(relayTags.length, 1);
        }),
    );
  });

  it.effect(
    "counts parallel tool calls as one turn and skips a soft cap equal to the hard cap",
    () => {
      const parallel = Array.from({ length: 6 }, (_, idx) => ({
        id: TurnItemId.make(`item:parallel-${idx}`),
        nodeId: NodeId.make(`node:parallel-${idx}`),
        runId: RUN_ID,
        ordinal: idx + 1,
        type: "command_execution",
        status: "completed",
        input: `rg parallel-${idx}`,
        startedAt: "2026-12-06T08:00:00.000Z",
        completedAt: `2026-12-06T08:00:0${idx + 1}.000Z`,
      }));
      assert.equal(
        PresetBudgetGuard.countToolRounds(
          RUN_ID,
          parallel as unknown as ReadonlyArray<OrchestrationV2TurnItem>,
        ),
        1,
      );
      let projection = makeProjection({
        tags: [formatMaxTurnsFallbackThreadTag(2)],
        completedTools: 6,
        turnItems: parallel,
      });
      return runGuard(
        () => projection,
        (guard, dispatched) =>
          Effect.gen(function* () {
            yield* guard.handle(sampleEvent);
            assert.isFalse(dispatched.some((cmd) => cmd.type === "run.interrupt"));
            projection = makeProjection({
              tags: [formatMaxTurnsFallbackThreadTag(2)],
              completedTools: 2,
            });
            yield* guard.handle(sampleEvent);
            assert.isTrue(dispatched.some((cmd) => cmd.type === "run.interrupt"));
          }),
      );
    },
  );

  it.effect("a one-turn budget interrupts without a soft wrap-up first", () => {
    const projection = makeProjection({
      tags: [formatMaxTurnsFallbackThreadTag(1)],
      completedTools: 1,
    });
    return runGuard(
      () => projection,
      (guard, dispatched) =>
        Effect.gen(function* () {
          yield* guard.handle(sampleEvent);
          assert.isFalse(dispatched.some((cmd) => cmd.type === "message.dispatch"));
          assert.isTrue(dispatched.some((cmd) => cmd.type === "run.interrupt"));
        }),
    );
  });

  it.effect("interrupts immediately on 3 consecutive identical tool calls", () =>
    Effect.gen(function* () {
      const repeatedItems = [1, 2, 3].map((idx) => ({
        id: TurnItemId.make(`item:loop-${idx}`),
        nodeId: NodeId.make(`node:loop-${idx}`),
        runId: RUN_ID,
        ordinal: idx,
        type: "dynamic_tool",
        status: "completed",
        toolName: "read_file",
        input: { path: "src/same.ts", startLine: 1 },
      }));
      assert.isTrue(
        PresetBudgetGuard.detectRepeatedToolCallLoop(
          repeatedItems as unknown as ReadonlyArray<OrchestrationV2TurnItem>,
        ),
      );
      assert.isFalse(
        PresetBudgetGuard.detectRepeatedToolCallLoop(
          repeatedItems.slice(0, 2) as unknown as ReadonlyArray<OrchestrationV2TurnItem>,
        ),
      );

      const currentProjection = makeProjection({
        tags: [formatPresetThreadTag("researcher")],
        usedTokens: 5_000,
        completedTools: 3,
        turnItems: repeatedItems,
      });
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      const testLayer = PresetBudgetGuard.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.empty,
              dispatch: (cmd) => {
                dispatched.push(cmd);
                return Effect.succeed({ sequence: 1, storedEvents: [] });
              },
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThread: () => Effect.succeed(currentProjection.thread as never),
              getThreadRecords: () => Effect.succeed(currentProjection as never),
            }),
            Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
              prepareProviderHandoff: () =>
                Effect.succeed({ summaryText: "Loop handoff" } as OrchestrationV2ContextHandoff),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const guard = yield* PresetBudgetGuard.PresetBudgetGuardService;
        yield* guard.handle(sampleEvent);
        const interrupt = dispatched.find((cmd) => cmd.type === "run.interrupt");
        assert.equal(interrupt?.reason, "Repeated identical tool call loop detected.");
      }).pipe(Effect.provide(testLayer));
    }),
  );
});
