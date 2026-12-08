import { assert, describe, it, vi } from "@effect/vitest";
import {
  EventId,
  formatPresetThreadTag,
  formatQuotaFallbackModelThreadTag,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  type ServerProvider,
  type ServerSettings,
  THREAD_TAG_QUOTA_FALLBACK,
  THREAD_TAG_READ_ONLY,
  ThreadId,
  TurnItemId,
} from "@coop-code/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsSvc from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as QuotaFallback from "./QuotaFallbackService.ts";

const NOW = DateTime.makeUnsafe("2026-12-06T08:00:00Z");
const PROJECT_ID = ProjectId.make("project:repo");
const PARENT_ID = ThreadId.make("thread:parent");
const CHILD_ID = ThreadId.make("thread:child");
const PTHREAD_ID = ProviderThreadId.make("pthread:1");
const INST_PRIMARY = ProviderInstanceId.make("codex-primary");
const INST_DISABLED = ProviderInstanceId.make("claude-disabled");
const INST_BACKUP = ProviderInstanceId.make("claude-backup");

const makeFailedRun = (runId: string, instanceId = INST_PRIMARY): OrchestrationV2Run =>
  ({
    id: RunId.make(runId),
    threadId: CHILD_ID,
    ordinal: 1,
    status: "failed",
    providerInstanceId: instanceId,
    providerThreadId: PTHREAD_ID,
  }) as unknown as OrchestrationV2Run;

describe("QuotaFallbackService", () => {
  it("matches only explicit 429/quota failures on failed runs and excludes disconnects, code errors, and user stops", () => {
    assert.isTrue(
      QuotaFallback.isExplicitQuotaRateLimitFailure(
        {
          class: "usage_limit",
          message: "HTTP 429 Too Many Requests",
          code: "rate_limit_exceeded",
          retryable: true,
        },
        "failed",
      ),
    );
    assert.isTrue(
      QuotaFallback.isExplicitQuotaRateLimitFailure(
        {
          class: "provider_error",
          message: "insufficient_quota on account",
          code: "quota_exceeded",
          retryable: false,
        },
        "failed",
      ),
    );
    assert.isFalse(
      QuotaFallback.isExplicitQuotaRateLimitFailure(
        { class: "usage_limit", message: "429", code: "429", retryable: true },
        "interrupted",
      ),
    );
    assert.isFalse(
      QuotaFallback.isExplicitQuotaRateLimitFailure(
        {
          class: "transport_error",
          message: "read ECONNRESET",
          code: "ECONNRESET",
          retryable: true,
        },
        "failed",
      ),
    );
    assert.isFalse(
      QuotaFallback.isExplicitQuotaRateLimitFailure(
        {
          class: "provider_error",
          message: "SyntaxError: Unexpected token",
          code: "invalid_json",
          retryable: false,
        },
        "failed",
      ),
    );
  });

  it.effect(
    "cools down 429 instance, switches to first enabled backup, attaches git disk snapshot, and expires cooldown on TestClock",
    () =>
      Effect.gen(function* () {
        const dispatched: Array<OrchestrationV2ServerCommand> = [];
        const gitExecute = vi.fn(({ args }: { readonly args: ReadonlyArray<string> }) =>
          Effect.succeed({
            exitCode: 0 as never,
            stdout: args[0] === "status" ? " M src/auth.ts" : " src/auth.ts | 4 ++--",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          } as never),
        );
        let currentTags: ReadonlyArray<string> = [formatPresetThreadTag("impl")];
        let currentRun = makeFailedRun("run:1", INST_PRIMARY);

        const settings = {
          quotaCooldownMinutes: 10,
          agentPresets: [
            {
              id: "impl",
              name: "Implementer",
              modelSelection: { instanceId: INST_PRIMARY, model: "gpt-5.4" },
              readOnly: false,
              maxContextTokens: null,
              maxTurnsFallback: 15,
              instructions: "",
              fallbackChain: [
                { instanceId: INST_PRIMARY, model: "gpt-5.4" },
                { instanceId: INST_DISABLED, model: "claude-opus-4-6" },
                { instanceId: INST_BACKUP, model: "claude-sonnet-4-5" },
              ],
            },
          ],
          fallbackChain: [],
          providers: {},
          projects: {},
        } as unknown as ServerSettings;

        const providers: ReadonlyArray<ServerProvider> = [
          { instanceId: INST_PRIMARY, enabled: true, availability: "available" },
          { instanceId: INST_DISABLED, enabled: false, availability: "available" },
          { instanceId: INST_BACKUP, enabled: true, availability: "available" },
        ] as unknown as ReadonlyArray<ServerProvider>;

        const subscribed = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const testLayer = QuotaFallback.layer.pipe(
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
                getThread: () =>
                  Effect.succeed({
                    id: CHILD_ID,
                    projectId: PROJECT_ID,
                    worktreePath: "/tmp/worktree-child",
                    lineage: {
                      parentThreadId: PARENT_ID,
                      rootThreadId: PARENT_ID,
                      relationshipToParent: "subagent",
                    },
                    archivedAt: null,
                    deletedAt: null,
                    tags: [...currentTags],
                  } as never),
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: {
                      id: CHILD_ID,
                      projectId: PROJECT_ID,
                      worktreePath: "/tmp/worktree-child",
                      lineage: {
                        parentThreadId: PARENT_ID,
                        rootThreadId: PARENT_ID,
                        relationshipToParent: "subagent",
                      },
                      archivedAt: null,
                      deletedAt: null,
                      tags: [...currentTags],
                    },
                    runs: [currentRun],
                    providerThreads: [{ id: PTHREAD_ID }],
                    turnItems: [
                      {
                        id: TurnItemId.make("item:err-1"),
                        runId: currentRun.id,
                        type: "error",
                        failure: {
                          class: "usage_limit",
                          message: "HTTP 429 rate_limit_exceeded",
                          code: "429",
                          retryable: true,
                        },
                      },
                    ],
                  } as unknown as OrchestrationV2ThreadProjection as never),
              }),
              Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
                prepareProviderHandoff: () =>
                  Effect.succeed({
                    summaryText: "Updated auth validator.",
                  } as OrchestrationV2ContextHandoff),
              }),
              Layer.mock(ServerSettingsSvc.ServerSettingsService)({
                getSettings: Effect.succeed(settings),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers),
              }),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedNone,
              }),
              Layer.mock(GitVcsDriver.GitVcsDriver)({ execute: gitExecute }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* QuotaFallback.QuotaFallbackService;
          yield* Effect.scoped(service.start().pipe(Effect.andThen(Deferred.await(subscribed))));
          assert.isTrue(yield* Deferred.isDone(released));
          const makeEvent = (payload: OrchestrationV2Run): OrchestrationV2DomainEvent => ({
            id: EventId.make(`evt:${payload.id}`),
            type: "run.updated",
            threadId: CHILD_ID,
            occurredAt: NOW,
            payload,
          });

          yield* service.handle(makeEvent(currentRun));
          assert.isTrue(yield* service.isInstanceCoolingDown(INST_PRIMARY));
          assert.equal(gitExecute.mock.calls.length, 2);

          const switchCmd = dispatched.find((c) => c.type === "provider.switch");
          assert.isDefined(switchCmd);
          assert.equal(switchCmd.modelSelection.instanceId, INST_BACKUP);
          assert.equal(switchCmd.modelSelection.model, "claude-sonnet-4-5");

          assert.isTrue(
            dispatched.some(
              (c) => c.type === "thread.tag.set" && c.tag === THREAD_TAG_QUOTA_FALLBACK && c.tagged,
            ),
          );
          assert.isTrue(
            dispatched.some(
              (c) =>
                c.type === "thread.tag.set" &&
                c.tag === formatQuotaFallbackModelThreadTag(`${INST_BACKUP}/claude-sonnet-4-5`) &&
                c.tagged,
            ),
          );

          const resumeCmd = dispatched.find((c) => c.type === "message.dispatch");
          assert.isDefined(resumeCmd);
          assert.include(resumeCmd.text, "Updated auth validator.");
          assert.include(resumeCmd.text, "## Disk Workspace Snapshot");
          assert.include(resumeCmd.text, "M src/auth.ts");
          assert.equal(resumeCmd.usageLimitContinuationOfRunId, currentRun.id);

          // Second 429 on INST_BACKUP exhausts the chain -> keeps limited state with no new switch.
          dispatched.length = 0;
          currentRun = makeFailedRun("run:2", INST_BACKUP);
          yield* service.handle(makeEvent(currentRun));
          assert.equal(dispatched.length, 0);

          // Advance TestClock past 10-minute cooldown; read-only thread skips git disk snapshot.
          yield* TestClock.adjust("11 minutes");
          assert.isFalse(yield* service.isInstanceCoolingDown(INST_PRIMARY));
          gitExecute.mock.calls.length = 0;
          currentTags = [formatPresetThreadTag("impl"), THREAD_TAG_READ_ONLY];
          currentRun = makeFailedRun("run:3", INST_BACKUP);
          yield* service.handle(makeEvent(currentRun));
          assert.equal(gitExecute.mock.calls.length, 0);
          assert.equal(dispatched.filter((c) => c.type === "provider.switch").length, 1);
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect("rejects main-thread failures via getThread without loading thread records", () =>
    Effect.gen(function* () {
      const getThreadRecords = vi.fn(() => Effect.die("unexpected getThreadRecords"));
      const testLayer = QuotaFallback.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.empty }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThread: () =>
                Effect.succeed({
                  id: PARENT_ID,
                  projectId: PROJECT_ID,
                  worktreePath: null,
                  lineage: {
                    parentThreadId: null,
                    rootThreadId: PARENT_ID,
                    relationshipToParent: null,
                  },
                  archivedAt: null,
                  deletedAt: null,
                  tags: [],
                } as never),
              getThreadRecords,
            }),
            Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
            Layer.mock(ServerSettingsSvc.ServerSettingsService)({}),
            Layer.mock(ProviderRegistry.ProviderRegistry)({}),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* QuotaFallback.QuotaFallbackService;
        yield* service.handle({
          id: EventId.make("evt:main-fail"),
          type: "run.updated",
          threadId: PARENT_ID,
          occurredAt: NOW,
          payload: makeFailedRun("run:main-1", INST_PRIMARY),
        });
        assert.equal(getThreadRecords.mock.calls.length, 0);
      }).pipe(Effect.provide(testLayer));
    }),
  );

  it("selectCompatibleFallbackCandidate prefers vision-capable models when requireVision is true and honors cooldowns", () => {
    const instDeepseek = ProviderInstanceId.make("deepseek-primary");
    const instQwen = ProviderInstanceId.make("qwen-coder");
    const instClaude = ProviderInstanceId.make("claude-vision");
    const instGemini = ProviderInstanceId.make("gemini-vision");

    const candidates = [
      { instanceId: instDeepseek, model: "deepseek-v4.1-flash[1m]" },
      { instanceId: instClaude, model: "claude-sonnet-4-5" },
      { instanceId: instQwen, model: "qwen3-coder" },
      { instanceId: instGemini, model: "gemini-2.5-pro" },
    ] as const;

    // Without requireVision, picks first non-cooling-down candidate.
    assert.deepEqual(
      QuotaFallback.selectCompatibleFallbackCandidate({
        candidates,
        isCoolingDown: () => false,
        requireVision: false,
      }),
      candidates[0],
    );

    // With requireVision, skips text-only deepseek and picks claude-sonnet-4-5.
    assert.deepEqual(
      QuotaFallback.selectCompatibleFallbackCandidate({
        candidates,
        isCoolingDown: () => false,
        requireVision: true,
      }),
      candidates[1],
    );

    // When claude is cooling down and requireVision is true, skips qwen-coder and picks gemini-2.5-pro.
    assert.deepEqual(
      QuotaFallback.selectCompatibleFallbackCandidate({
        candidates,
        isCoolingDown: (id) => id === instClaude,
        requireVision: true,
      }),
      candidates[3],
    );

    // When all candidates are cooling down, returns undefined.
    assert.isUndefined(
      QuotaFallback.selectCompatibleFallbackCandidate({
        candidates,
        isCoolingDown: () => true,
        requireVision: true,
      }),
    );
  });
});
