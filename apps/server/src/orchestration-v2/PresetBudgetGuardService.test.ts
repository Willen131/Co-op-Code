import { assert, describe, it, vi } from "@effect/vitest";
import {
  EventId,
  formatMaxContextTokensThreadTag,
  formatMaxTurnsFallbackThreadTag,
  NodeId,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  THREAD_TAG_RELAY_NEEDED,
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
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";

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
    providerThreads: [{ id: PROVIDER_THREAD_ID, providerSessionId: PROVIDER_SESSION_ID }],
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
    turnItems: Array.from({ length: options.completedTools }, (_, idx) => ({
      id: TurnItemId.make(`item:tool-${idx + 1}`),
      nodeId: NodeId.make(`node:tool-${idx + 1}`),
      runId: RUN_ID,
      type: "command_execution",
      status: "completed",
      input: "rg foo",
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
        const interrupt = vi.fn(() => Effect.void);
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
                getThreadRecords: () => Effect.succeed(currentProjection as never),
              }),
              Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({ interrupt }),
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
          assert.equal(interrupt.mock.calls.length, 0);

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

          // 100% cap: graceful interrupt + ContextHandoffService extraction + relay-needed tag.
          currentProjection = makeProjection({
            tags: [formatMaxContextTokensThreadTag(100_000)],
            usedTokens: 100_000,
            completedTools: 2,
          });
          yield* guard.handle(sampleEvent);
          assert.equal(interrupt.mock.calls.length, 1);
          assert.equal(prepareProviderHandoff.mock.calls.length, 1);
          const latestHandoff = yield* guard.getLatestHandoff(CHILD_ID);
          assert.equal(latestHandoff?.summaryText, "Completed A; remaining B.");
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
      const interrupt = vi.fn(() => Effect.void);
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
              getThreadRecords: () => Effect.succeed(currentProjection as never),
            }),
            Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({ interrupt }),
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
        assert.equal(interrupt.mock.calls.length, 1);
      }).pipe(Effect.provide(testLayer));
    }),
  );
});
