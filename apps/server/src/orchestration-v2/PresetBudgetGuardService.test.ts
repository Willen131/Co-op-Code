import { assert, describe, it, vi } from "@effect/vitest";
import {
  EventId,
  formatMaxContextTokensThreadTag,
  formatMaxToolCallsThreadTag,
  formatMaxTurnsFallbackThreadTag,
  formatPresetThreadTag,
  MessageId,
  ProjectId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  ProviderDriverKind,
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
import { formatSearchToolLabel } from "@coop-code/shared/toolActivity";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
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
  readonly root?: boolean;
  readonly waiting?: boolean;
}): OrchestrationV2ThreadProjection {
  return {
    thread: {
      id: CHILD_ID,
      lineage: {
        parentThreadId: options.root ? null : PARENT_ID,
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
        status: options.waiting ? "waiting" : "running",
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
    "ignores initial cache_read spikes before any substantive tool finishes, then steers once at 85% and allows one unconfirmed round at 100%",
    () =>
      Effect.gen(function* () {
        let currentProjection = makeProjection({
          tags: [formatMaxContextTokensThreadTag(100_000)],
          usedTokens: 96_000,
          completedTools: 0,
        });
        const dispatched: Array<OrchestrationV2ServerCommand> = [];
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

          currentProjection = makeProjection({
            tags: [formatMaxContextTokensThreadTag(100_000)],
            usedTokens: 100_000,
            completedTools: 2,
          });
          yield* guard.handle(sampleEvent);
          assert.isFalse(dispatched.some((cmd) => cmd.type === "run.interrupt"));
          currentProjection = makeProjection({
            tags: [formatMaxContextTokensThreadTag(100_000)],
            usedTokens: 100_000,
            completedTools: 3,
          });
          yield* guard.handle(sampleEvent);
          yield* guard.handle(sampleEvent);
          const interrupts = dispatched.filter((cmd) => cmd.type === "run.interrupt");
          assert.equal(interrupts.length, 1);
          assert.equal(interrupts[0]?.runId, RUN_ID);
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

  const runGuard = Effect.fn("test.runGuard")(function* (
    projection: () => OrchestrationV2ThreadProjection,
    body: (
      guard: PresetBudgetGuard.PresetBudgetGuardServiceShape,
      dispatched: ReadonlyArray<OrchestrationV2ServerCommand>,
    ) => Effect.Effect<void>,
    fail?: (cmd: OrchestrationV2ServerCommand) => boolean,
  ) {
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const testLayer = PresetBudgetGuard.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.empty,
            dispatch: (cmd) => {
              if (fail?.(cmd)) return Effect.die("dispatch failed");
              dispatched.push(cmd);
              return Effect.succeed({ sequence: 1, storedEvents: [] });
            },
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: () => Effect.succeed(projection().thread as never),
            getThreadRecords: () => Effect.succeed(projection() as never),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const guard = yield* PresetBudgetGuard.PresetBudgetGuardService;
      yield* body(guard, dispatched);
    }).pipe(Effect.provide(testLayer));
  });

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
          const contextMessageId = dispatched.find(
            (cmd) => cmd.type === "message.dispatch",
          )!.messageId;
          projection = makeProjection({ tags, usedTokens: 87_000, completedTools: 10 });
          projection = makeProjection({
            tags,
            usedTokens: 87_000,
            completedTools: 10,
            turnItems: [
              ...projection.turnItems,
              { ...call(11, 0), type: "user_message", messageId: contextMessageId },
            ],
          });
          yield* guard.handle(sampleEvent);
          assert.isFalse(dispatched.some((cmd) => cmd.type === "run.interrupt"));
          projection = makeProjection({ tags, usedTokens: 87_000, completedTools: 11 });
          yield* guard.handle(sampleEvent);
          assert.equal(
            dispatched.find((cmd) => cmd.type === "run.interrupt")?.reason,
            "Tool step budget hard limit reached.",
          );
        }),
    );
  });

  it.effect.each([formatMaxTurnsFallbackThreadTag(1), formatMaxToolCallsThreadTag(1)])(
    "interrupts immediately for %s",
    (tag) => {
      const projection = makeProjection({
        tags: [tag],
        completedTools: 1,
      });
      return runGuard(
        () => projection,
        (guard, dispatched) =>
          Effect.gen(function* () {
            yield* guard.handle(sampleEvent);
            assert.isFalse(dispatched.some((cmd) => cmd.type === "message.dispatch"));
            const stop = dispatched.findIndex((cmd) => cmd.type === "run.interrupt");
            const relay = dispatched.findIndex(
              (cmd) => cmd.type === "thread.tag.set" && cmd.tag === THREAD_TAG_RELAY_NEEDED,
            );
            assert.isAtLeast(relay, 0);
            assert.isBelow(relay, stop);
          }),
      );
    },
  );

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
      yield* runGuard(
        () => currentProjection,
        (guard, dispatched) =>
          Effect.gen(function* () {
            yield* guard.handle(sampleEvent);
            const interrupt = dispatched.find((cmd) => cmd.type === "run.interrupt");
            assert.equal(interrupt?.reason, "Repeated identical tool call loop detected.");
          }),
      );
    }),
  );

  const call = (ordinal: number, start: number, end = start) => ({
    id: TurnItemId.make(`item:${ordinal}`),
    threadId: CHILD_ID,
    nodeId: null,
    runId: RUN_ID,
    nativeItemRef: null,
    providerThreadId: null,
    providerTurnId: null,
    parentItemId: null,
    title: null,
    ordinal,
    status: "completed" as const,
    type: "command_execution" as const,
    input: `rg ${ordinal}`,
    startedAt: DateTime.add(NOW, { milliseconds: start }),
    completedAt: DateTime.add(NOW, { milliseconds: end }),
    updatedAt: NOW,
  });
  const batch = (count: number) => Array.from({ length: count }, (_, i) => call(i + 1, 0));
  const steerUpdate = (messageId: MessageId, status: "pending" | "completed", runId = RUN_ID) =>
    ({
      ...sampleEvent,
      id: EventId.make(`event:${runId}:${messageId}:${status}`),
      type: "turn-item.updated",
      runId,
      payload: {
        ...call(2, 2),
        id: TurnItemId.make(`item:${messageId}`),
        runId,
        type: "user_message",
        createdBy: "agent",
        creationSource: "server",
        messageId,
        inputIntent: "steer",
        text: "wrap",
        attachments: [],
        status,
        startedAt: NOW,
        completedAt: status === "pending" ? null : NOW,
      },
    }) satisfies OrchestrationV2DomainEvent;
  const interruption = (commands: ReadonlyArray<OrchestrationV2ServerCommand>) =>
    commands.find((c) => c.type === "run.interrupt");
  const steers = (commands: ReadonlyArray<OrchestrationV2ServerCommand>) =>
    commands.filter((c) => c.type === "message.dispatch");

  it("merges overlapping intervals and short gaps within the run, keeping untimed calls separate", () => {
    const rounds = (...items: OrchestrationV2TurnItem[]) =>
      PresetBudgetGuard.countToolRounds(RUN_ID, items);
    assert.equal(rounds(...batch(5)), 1);
    const open = { ...call(4, 0), status: "running" as const, completedAt: null };
    assert.equal(rounds(open), 0);
    assert.equal(rounds(open, call(1, 0), call(2, 500), call(3, 1000)), 1);
    const later = [call(5, 0), call(6, 500), call(7, 1000)];
    assert.equal(rounds({ ...open, monitor: true }, ...later), 3);
    assert.equal(rounds({ ...call(4, 0, 2000), monitor: true }, ...later), 3);
    const child = {
      ...open,
      type: "subagent" as const,
      subagentId: NodeId.make("node:child"),
      origin: "app_owned" as const,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: INSTANCE_ID,
      childThreadId: CHILD_ID,
      prompt: "Inspect",
      result: null,
    };
    assert.equal(rounds(child, ...later), 3);
    assert.equal(
      rounds({ ...child, status: "completed", completedAt: call(4, 2000).completedAt }, ...later),
      3,
    );
    assert.equal(
      rounds(call(1, 0), { ...open, startedAt: call(4, 400).startedAt }, call(2, 500)),
      2,
    );
    assert.equal(rounds(call(1, 0, 2000), call(2, 1, 30), call(3, 1000, 2500), call(4, 2750)), 1);
    assert.equal(rounds(call(1, 0), call(2, 250), call(3, 501)), 2);
    assert.equal(
      rounds(
        call(1, 0),
        { ...call(2, 50), type: "reasoning", text: "", streaming: false, runId: null },
        call(3, 100),
      ),
      1,
    );
    assert.equal(rounds(call(1, 0), { ...call(2, 1), startedAt: null, completedAt: null }), 2);
    for (const type of ["assistant_message", "reasoning"] as const) {
      const separator = {
        ...call(2, 10),
        type,
        text: "",
        streaming: false,
        messageId: MessageId.make("msg:sep"),
      };
      assert.equal(rounds(call(1, 0), separator, call(3, 100)), 2);
      assert.equal(rounds(call(1, 0, 2000), separator, call(3, 100)), 1);
    }
  });

  it("distinguishes search directories from titles, result files and path fields", () => {
    const searches = ["a/src", "b/src", "c/src"].map((path, index) => ({
      ...call(index + 1, 0),
      type: "file_search" as const,
      pattern: "needle",
      title: formatSearchToolLabel({ pattern: "needle", path }) ?? null,
      results: [],
    }));
    assert.isFalse(PresetBudgetGuard.detectRepeatedToolCallLoop(searches));
    for (const title of [null, "Searched needle"]) {
      assert.isFalse(
        PresetBudgetGuard.detectRepeatedToolCallLoop(searches.map((item) => ({ ...item, title }))),
      );
    }
    assert.isFalse(
      PresetBudgetGuard.detectRepeatedToolCallLoop(
        searches.map((item) => ({
          ...item,
          pattern: "needle in a/src",
          title: "Searched needle in a/src",
          path: "",
          paths: [],
        })),
      ),
    );
    for (const scope of [
      { path: "a/src" },
      { results: [{ fileName: "a/src/index.ts" }] },
      { title: "Searched needle in a/src" },
    ]) {
      assert.isTrue(
        PresetBudgetGuard.detectRepeatedToolCallLoop(
          searches.map((item) => ({ ...item, ...scope })),
        ),
      );
    }
    for (const scope of [
      { title: "search in b" },
      { results: [{ fileName: "b/index.ts" }] },
      { path: "b" },
      { directory: "b" },
    ]) {
      const items = batch(3).map((c) => ({
        ...c,
        type: "file_search" as const,
        pattern: "needle",
        title: "search in a",
        results: [{ fileName: "a/index.ts" }],
        path: "a",
        directory: "a",
      }));
      assert.isTrue(PresetBudgetGuard.detectRepeatedToolCallLoop(items));
      assert.isFalse(
        PresetBudgetGuard.detectRepeatedToolCallLoop([
          ...items.slice(0, 2),
          { ...items[2]!, ...scope },
        ]),
      );
    }
  });

  it.effect(
    "counts only finished tools, deduplicates paired nodes and groups node-only calls by time",
    () => {
      const tags = [formatMaxToolCallsThreadTag(4), formatMaxTurnsFallbackThreadTag(2)];
      const paired = NodeId.make("node:paired");
      const toolNode = {
        id: paired,
        threadId: CHILD_ID,
        runId: RUN_ID,
        parentNodeId: null,
        rootNodeId: paired,
        kind: "tool_call" as const,
        status: "completed" as const,
        countsForRun: true,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: NOW,
        completedAt: NOW,
      };
      const initial = makeProjection({
        tags,
        completedTools: 0,
        turnItems: [
          { ...call(1, 0), nodeId: paired },
          { ...call(2, 2), status: "failed" },
          { ...call(3, 3), status: "running" },
          { ...call(4, 4), runId: null },
        ],
      });
      let projection = { ...initial, nodes: [toolNode, { ...toolNode, runId: null }] };
      return runGuard(
        () => projection,
        (guard, commands) =>
          Effect.gen(function* () {
            yield* guard.handle(sampleEvent);
            assert.lengthOf(steers(commands), 1);
            assert.include(steers(commands)[0]!.text, "Context budget");
            projection = {
              ...projection,
              nodes: [...projection.nodes, { ...toolNode, id: NodeId.make("node:extra") }],
            };
            yield* guard.handle(sampleEvent);
            assert.lengthOf(steers(commands), 2);
            assert.isUndefined(interruption(commands));
          }),
      );
    },
  );

  it.effect(
    "steers at 80%, accepts only the completed matching steer, and requires new work",
    () => {
      const tags = [formatMaxToolCallsThreadTag(10)];
      let projection = makeProjection({ tags, completedTools: 7 });
      return runGuard(
        () => projection,
        (guard, commands) =>
          Effect.gen(function* () {
            yield* guard.handle(sampleEvent);
            assert.isEmpty(commands);
            projection = makeProjection({ tags, completedTools: 8 });
            yield* Effect.all([guard.handle(sampleEvent), guard.handle(sampleEvent)], {
              concurrency: "unbounded",
            });
            assert.lengthOf(steers(commands), 1);
            assert.isTrue(
              commands.some(
                (c) => c.type === "thread.tag.set" && c.tag === THREAD_TAG_TOOL_BUDGET_WRAP,
              ),
            );
            const { messageId, text } = steers(commands)[0]!;
            assert.include(text, "Remaining: None");
            const optimistic = steerUpdate(messageId, "completed");
            projection = {
              ...projection,
              turnItems: [...projection.turnItems, optimistic.payload, call(9, 0), call(10, 10)],
            };
            yield* guard.handle(optimistic);
            yield* guard.handle(sampleEvent);
            assert.isUndefined(interruption(commands));
            yield* guard.handle(steerUpdate(messageId, "pending"));
            yield* guard.handle(steerUpdate(MessageId.make("message:other"), "completed"));
            yield* guard.handle(steerUpdate(messageId, "completed", RunId.make("run:other")));
            yield* guard.handle(sampleEvent);
            assert.isUndefined(interruption(commands));
            yield* guard.handle({ ...optimistic, id: EventId.make("event:ack") });
            yield* guard.handle(sampleEvent);
            assert.isUndefined(interruption(commands));
            projection = { ...projection, turnItems: [...projection.turnItems, call(11, 20)] };
            yield* guard.handle(sampleEvent);
            assert.isUndefined(interruption(commands));
            projection = { ...projection, turnItems: [...projection.turnItems, call(12, 500)] };
            yield* guard.handle(sampleEvent);
            assert.isDefined(interruption(commands));
          }),
      );
    },
  );

  it.effect("stops on the first new round after a confirmed steer at the soft threshold", () => {
    const tags = [formatMaxToolCallsThreadTag(3)];
    let projection = makeProjection({ tags, completedTools: 2 });
    return runGuard(
      () => projection,
      (guard, commands) =>
        Effect.gen(function* () {
          yield* guard.handle(sampleEvent);
          const { messageId } = steers(commands)[0]!;
          yield* guard.handle(steerUpdate(messageId, "pending"));
          yield* guard.handle(steerUpdate(messageId, "completed"));
          assert.isUndefined(interruption(commands));
          projection = makeProjection({ tags, completedTools: 3 });
          yield* guard.handle(sampleEvent);
          assert.isDefined(interruption(commands));
        }),
    );
  });

  it.effect(
    "allows one new round without a provider receipt even with an optimistic completed item",
    () => {
      const tags = [formatMaxToolCallsThreadTag(3)];
      let projection = makeProjection({ tags, completedTools: 2 });
      return runGuard(
        () => projection,
        (guard, commands) =>
          Effect.gen(function* () {
            yield* guard.handle(sampleEvent);
            const { messageId } = steers(commands)[0]!;
            const optimistic = steerUpdate(messageId, "completed");
            yield* guard.handle(steerUpdate(messageId, "pending", RunId.make("run:other")));
            yield* guard.handle(optimistic);
            projection = {
              ...projection,
              turnItems: [...projection.turnItems, optimistic.payload, call(3, 0)],
            };
            yield* guard.handle(sampleEvent);
            assert.isUndefined(interruption(commands));
            projection = { ...projection, turnItems: [...projection.turnItems, call(4, 500)] };
            yield* guard.handle(sampleEvent);
            assert.isDefined(interruption(commands));
          }),
      );
    },
  );

  it.effect(
    "steers after a jump, ignores same-round progress and stops at the tool ceiling",
    () => {
      const tags = [formatMaxToolCallsThreadTag(10)];
      const make = (n: number) =>
        makeProjection({
          tags,
          completedTools: n,
          turnItems: [
            { ...call(100, 0), status: "running", completedAt: null },
            ...Array.from({ length: n }, (_, i) => call(i + 1, i < 24 ? 0 : (i - 23) * 500)),
          ],
        });
      let projection = make(24);
      return runGuard(
        () => projection,
        (guard, commands) =>
          Effect.gen(function* () {
            yield* guard.handle(sampleEvent);
            assert.lengthOf(steers(commands), 1);
            const { messageId } = steers(commands)[0]!;
            yield* guard.handle(steerUpdate(messageId, "pending"));
            yield* guard.handle(steerUpdate(messageId, "completed"));
            projection = make(35);
            yield* guard.handle(sampleEvent);
            assert.isUndefined(interruption(commands));
            projection = make(36);
            yield* guard.handle(sampleEvent);
            assert.isDefined(interruption(commands));
          }),
      );
    },
  );

  it.effect(
    "uses the default 100-tool ceiling for context and keeps its grace separate from tool grace",
    () => {
      const tags = [formatMaxContextTokensThreadTag(100_000)];
      const make = (n: number) =>
        makeProjection({ tags, usedTokens: 100_000, completedTools: n, turnItems: batch(n) });
      let projection = make(2);
      return runGuard(
        () => projection,
        (guard, commands) =>
          Effect.gen(function* () {
            yield* guard.handle(sampleEvent);
            projection = make(110);
            yield* guard.handle(sampleEvent);
            assert.lengthOf(steers(commands), 2);
            projection = make(119);
            yield* guard.handle(sampleEvent);
            assert.isUndefined(interruption(commands));
            projection = make(120);
            yield* guard.handle(sampleEvent);
            assert.equal(interruption(commands)?.reason, "Context budget hard limit reached.");
          }),
      );
    },
  );

  it.effect(
    "respects explicit turns alone and clears both soft and hard state when a run ends",
    () => {
      const tags = [formatMaxTurnsFallbackThreadTag(5)];
      let projection = makeProjection({ tags, completedTools: 3 });
      return runGuard(
        () => projection,
        (guard, commands) =>
          Effect.gen(function* () {
            for (let i = 1; i <= 2; i++) {
              yield* guard.handle(sampleEvent);
              assert.lengthOf(steers(commands), i);
              projection = makeProjection({ tags, completedTools: 5 });
              yield* guard.handle(sampleEvent);
              assert.lengthOf(
                commands.filter((c) => c.type === "run.interrupt"),
                i,
              );
              yield* guard.handle({
                ...sampleEvent,
                type: "run.updated",
                payload: { ...projection.runs[0]!, status: "completed" },
              });
              projection = makeProjection({ tags, completedTools: 3 });
            }
          }),
      );
    },
  );

  it.effect.each([true, false])(
    "freezes a bound root budget at start until the queued run starts (preset %s)",
    (preset) => {
      const tags = [formatPresetThreadTag("researcher")];
      let projection = makeProjection({
        tags: preset ? tags : [formatMaxToolCallsThreadTag(1)],
        root: true,
        completedTools: 0,
      });
      return runGuard(
        () => projection,
        (guard, commands) =>
          Effect.gen(function* () {
            const first = projection.runs[0]!;
            yield* guard.handle({
              ...sampleEvent,
              type: "run.created",
              payload: { ...first, status: "starting" },
            });
            projection = makeProjection({
              tags: [...tags, formatMaxToolCallsThreadTag(1)],
              root: true,
              completedTools: 1,
            });
            yield* guard.handle({
              ...sampleEvent,
              type: "thread.tags-updated",
              payload: projection.thread,
            });
            const next = { ...first, id: RunId.make("run:queued") };
            yield* guard.handle({
              ...sampleEvent,
              type: "run.created",
              payload: { ...next, status: "queued" },
            });
            const last = { ...first, id: RunId.make("run:second-queued") };
            projection = makeProjection({
              tags: [...tags, formatMaxToolCallsThreadTag(100)],
              root: true,
              completedTools: 1,
            });
            yield* guard.handle({
              ...sampleEvent,
              type: "thread.tags-updated",
              payload: projection.thread,
            });
            yield* guard.handle({
              ...sampleEvent,
              type: "run.created",
              payload: { ...last, status: "queued" },
            });
            yield* guard.handle({ ...sampleEvent, type: "run.updated", payload: first });
            assert.isEmpty(commands);
            yield* guard.handle({
              ...sampleEvent,
              type: "run.updated",
              payload: { ...first, status: "completed" },
            });
            projection = {
              ...projection,
              runs: [next],
              turnItems: [{ ...call(1, 0), runId: next.id }],
            };
            yield* guard.handle({
              ...sampleEvent,
              type: "provider-thread.updated",
              payload: projection.providerThreads[0]!,
            });
            yield* guard.handle({ ...sampleEvent, type: "run.updated", payload: next });
            assert.equal(interruption(commands)?.runId, next.id);
            yield* guard.handle({
              ...sampleEvent,
              type: "run.updated",
              payload: { ...next, status: "interrupted" },
            });
            projection = {
              ...projection,
              runs: [last],
              turnItems: [{ ...call(1, 0), runId: last.id }],
            };
            yield* guard.handle({ ...sampleEvent, type: "run.updated", payload: last });
            assert.lengthOf(
              commands.filter((c) => c.type === "run.interrupt"),
              1,
            );
          }),
      );
    },
  );

  it.effect(
    "takes preset tags at release after preparation without inferring a 15-round cap",
    () => {
      let projection = makeProjection({
        tags: [formatMaxToolCallsThreadTag(1)],
        root: true,
        completedTools: 1,
      });
      return runGuard(
        () => projection,
        (guard, commands) =>
          Effect.gen(function* () {
            yield* guard.handle({
              ...sampleEvent,
              type: "run.created",
              payload: { ...projection.runs[0]!, status: "preparing" },
            });
            const tags = [formatPresetThreadTag("researcher")];
            projection = makeProjection({ tags, root: true, completedTools: 16 });
            yield* guard.handle({
              ...sampleEvent,
              type: "thread.tags-updated",
              payload: projection.thread,
            });
            yield* guard.handle({
              ...sampleEvent,
              type: "run.updated",
              payload: { ...projection.runs[0]!, status: "starting" },
            });
            yield* guard.handle(sampleEvent);
            assert.isEmpty(commands);
            projection = makeProjection({ tags, root: true, completedTools: 80 });
            yield* guard.handle(sampleEvent);
            assert.lengthOf(steers(commands), 1);
          }),
      );
    },
  );

  it.effect("never steers waiting runs and retries a failed steer after resuming", () => {
    const tags = [formatMaxToolCallsThreadTag(3)];
    let projection = makeProjection({ tags, completedTools: 2, waiting: true });
    let attempts = 0;
    return runGuard(
      () => projection,
      (guard, commands) =>
        Effect.gen(function* () {
          yield* guard.handle(sampleEvent);
          assert.equal(attempts, 0);
          projection = makeProjection({ tags, completedTools: 2 });
          yield* guard.handle(sampleEvent);
          yield* guard.handle(sampleEvent);
          assert.equal(attempts, 2);
          assert.lengthOf(steers(commands), 1);
        }),
      (cmd) => cmd.type === "message.dispatch" && ++attempts === 1,
    );
  });

  it.effect(
    "bounds failed steering without interrupting the first batch and retries failed stops",
    () => {
      const tags = [formatMaxToolCallsThreadTag(3)];
      let projection = makeProjection({ tags, completedTools: 3 });
      let attempts = 0;
      return runGuard(
        () => projection,
        (guard, commands) =>
          Effect.gen(function* () {
            yield* guard.handle(sampleEvent);
            assert.equal(attempts, 0);
            projection = makeProjection({ tags, completedTools: 4 });
            yield* guard.handle(sampleEvent);
            assert.equal(attempts, 0);
            projection = makeProjection({ tags, completedTools: 5 });
            yield* guard.handle(sampleEvent);
            yield* guard.handle(sampleEvent);
            assert.equal(attempts, 2);
            assert.lengthOf(
              commands.filter((c) => c.type === "run.interrupt"),
              1,
            );
          }),
        (cmd) =>
          cmd.type === "message.dispatch" || (cmd.type === "run.interrupt" && ++attempts === 1),
      );
    },
  );

  it.effect(
    "loads round boundaries and the exact completed steer from the active run in SQLite",
    () => {
      const commands: OrchestrationV2ServerCommand[] = [];
      const storeLayer = ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
      const layer = PresetBudgetGuard.layer.pipe(
        Layer.provideMerge(storeLayer),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Orchestrator.OrchestratorV2)({
              dispatch: (cmd) => {
                commands.push(cmd);
                return Effect.succeed({ sequence: 1, storedEvents: [] });
              },
            }),
          ),
        ),
      );
      return Effect.gen(function* () {
        const guard = yield* PresetBudgetGuard.PresetBudgetGuardService;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const modelSelection = { instanceId: INSTANCE_ID, model: "test" };
        yield* store.apply({
          ...sampleEvent,
          type: "thread.created",
          payload: {
            id: CHILD_ID,
            projectId: ProjectId.make("project:test"),
            title: "Test",
            createdBy: "user",
            creationSource: "web",
            providerInstanceId: INSTANCE_ID,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: PARENT_ID,
              relationshipToParent: "subagent",
              rootThreadId: PARENT_ID,
            },
            forkedFrom: null,
            createdAt: NOW,
            updatedAt: NOW,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
            tags: [formatMaxTurnsFallbackThreadTag(2)],
          },
        });
        yield* store.apply({
          ...sampleEvent,
          type: "run.created",
          runId: RUN_ID,
          id: EventId.make("event:create-run"),
          payload: {
            id: RUN_ID,
            threadId: CHILD_ID,
            ordinal: 1,
            providerInstanceId: INSTANCE_ID,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make("message:start"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: NOW,
            startedAt: NOW,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        const add = Effect.fn("test.addTurnItem")(function* (payload: OrchestrationV2TurnItem) {
          yield* store.apply({
            ...sampleEvent,
            id: EventId.make(`event:${payload.ordinal}`),
            type: "turn-item.updated",
            runId: RUN_ID,
            payload,
          });
        });
        yield* add(call(1, 0));
        yield* guard.handle(sampleEvent);
        const { messageId } = steers(commands)[0]!;
        const optimistic = steerUpdate(messageId, "completed");
        yield* store.apply(optimistic);
        yield* guard.handle(optimistic);
        yield* add(call(3, 5));
        yield* guard.handle(sampleEvent);
        assert.isUndefined(interruption(commands));
        yield* add({ ...call(4, 6), type: "reasoning", text: "continue", streaming: false });
        yield* add(call(5, 7));
        yield* guard.handle(sampleEvent);
        assert.isUndefined(interruption(commands));
        const pending = steerUpdate(messageId, "pending");
        const receipt = { ...optimistic, id: EventId.make("event:ack") };
        yield* store.apply(pending);
        yield* store.apply(receipt);
        yield* guard.handle(pending);
        yield* guard.handle(sampleEvent);
        assert.isUndefined(interruption(commands));
        yield* guard.handle(receipt);
        yield* guard.handle(sampleEvent);
        assert.isUndefined(interruption(commands));
        yield* add(call(6, 500));
        yield* guard.handle(sampleEvent);
        assert.isDefined(interruption(commands));
      }).pipe(Effect.provide(layer));
    },
  );
});
