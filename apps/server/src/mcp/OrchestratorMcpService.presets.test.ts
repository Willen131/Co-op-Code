// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type AgentPreset,
  type ChatAttachment,
  DEFAULT_AGENT_PRESET_MAX_TOOL_CALLS,
  EnvironmentId,
  formatDelegatedAttachmentIdThreadTag,
  formatMaxContextTokensThreadTag,
  formatMaxToolCallsThreadTag,
  formatMaxTurnsFallbackThreadTag,
  formatModelFallbackNoticeThreadTag,
  formatQuotaFallbackModelThreadTag,
  formatRelayIndexThreadTag,
  formatRelayOriginBaseCommitThreadTag,
  formatRelayRootThreadTag,
  MessageId,
  NodeId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  THREAD_TAG_QUOTA_FALLBACK,
  THREAD_TAG_RELAY_NEEDED,
  ThreadId,
} from "@coop-code/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import { createAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isProtectedByRelayChain } from "../storageCleanup.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { buildRelayDiffAnchorSection, mergePresetTaskPrompt } from "./OrchestratorMcpService.ts";

const makePreset = (overrides: Partial<AgentPreset> = {}): AgentPreset => ({
  id: "sec-audit",
  name: "Security Audit",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  readOnly: true,
  maxContextTokens: 64_000,
  maxTurnsFallback: 15,
  instructions: "Check OWASP issues only.",
  skills: ["security-check"],
  ...overrides,
});

it("merges preset instructions, deduplicated skills union, and task while allowing blank instructions", () => {
  const merged = mergePresetTaskPrompt(makePreset(), {
    task: "Inspect auth middleware",
    skills: ["security-check", "git-diff"],
  });
  assert.strictEqual(
    merged,
    "Check OWASP issues only.\n\nActivate and follow these skills: `security-check`, `git-diff`.\n\nInspect auth middleware",
  );

  const blankInstructions = mergePresetTaskPrompt(makePreset({ instructions: "   ", skills: [] }), {
    task: "Quick check",
  });
  assert.strictEqual(blankInstructions, "Quick check");
});

it("protects shared relay worktrees while relay chain or parent is unsettled and releases after settlement", () => {
  const settledAt: DateTime.Utc = DateTime.makeUnsafe("2026-12-06T08:00:00.000Z");
  const parentId = ThreadId.make("parent-1");
  const baton1Id = ThreadId.make("baton-1");
  const baton2Id = ThreadId.make("baton-2");
  const lineage = {
    parentThreadId: parentId,
    rootThreadId: parentId,
    parentNodeId: null,
    relationshipToParent: "subagent" as const,
  };

  const pendingBaton = {
    id: baton1Id,
    tags: [
      formatRelayRootThreadTag(baton1Id),
      formatRelayIndexThreadTag(0),
      THREAD_TAG_RELAY_NEEDED,
    ],
    archivedAt: null,
    deletedAt: null,
    settledAt,
    lineage,
  };
  assert.isTrue(isProtectedByRelayChain([pendingBaton], [pendingBaton]));

  const settledBaton1 = {
    ...pendingBaton,
    tags: [formatRelayRootThreadTag(baton1Id), formatRelayIndexThreadTag(0)],
  };
  const activeBaton2 = {
    id: baton2Id,
    tags: [formatRelayRootThreadTag(baton1Id), formatRelayIndexThreadTag(1)],
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    lineage,
  };
  assert.isTrue(isProtectedByRelayChain([settledBaton1], [settledBaton1, activeBaton2]));

  const settledParent = {
    id: parentId,
    tags: [],
    archivedAt: null,
    deletedAt: null,
    settledAt,
  };
  const settledBaton2 = { ...activeBaton2, settledAt };
  assert.isFalse(
    isProtectedByRelayChain(
      [settledBaton1, settledBaton2],
      [settledParent, settledBaton1, settledBaton2],
    ),
  );
});

it.effect("applies migration 0106 columns to scheduled_tasks", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const cols = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
    const names = new Set(cols.map((col) => col.name));
    assert.isTrue(names.has("preset_id"));
    assert.isTrue(names.has("local_event_kind"));
    assert.isTrue(names.has("silent_on_pass"));
    assert.isTrue(names.has("idle_delay_seconds"));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const makeProvider = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver?: ProviderDriverKind;
  readonly models: ReadonlyArray<string>;
  readonly enabled?: boolean;
  readonly status?: ServerProvider["status"];
}): ServerProvider => ({
  instanceId: input.instanceId,
  driver: input.driver ?? ProviderDriverKind.make("codex"),
  enabled: input.enabled ?? true,
  installed: input.enabled !== false,
  version: input.enabled === false ? null : "test",
  status: input.status ?? (input.enabled === false ? "disabled" : "ready"),
  auth: { status: input.enabled === false ? "unauthenticated" : "authenticated" },
  checkedAt: "2026-12-08T00:00:00.000Z",
  models: input.models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
  slashCommands: [],
  skills: [],
});

function makeDelegateHarness(input: {
  readonly presets: ReadonlyArray<AgentPreset>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly adapterIds?: ReadonlyArray<ProviderInstanceId>;
  readonly parentModel?: { readonly instanceId: ProviderInstanceId; readonly model: string };
  readonly parentAttachments?: ReadonlyArray<ChatAttachment>;
  readonly relayShells?: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly headCommit?: string;
  readonly diffSummary?: string;
  readonly parentLineage?: {
    readonly parentThreadId: ThreadId | null;
    readonly rootThreadId: ThreadId;
    readonly parentNodeId: null;
    readonly relationshipToParent: "subagent" | null;
  };
}) {
  const parentThreadId = ThreadId.make("thread-preset-parent");
  const projectId = ProjectId.make("project-preset");
  const parentRunId = RunId.make("run-preset-parent");
  const parentNodeId = NodeId.make("node-preset-parent");
  const parentModel = input.parentModel ?? {
    instanceId: input.providers[0]!.instanceId,
    model: input.providers[0]!.models[0]?.slug ?? "gpt-5",
  };
  const commands: Array<Record<string, unknown>> = [];
  const childTagsByThread = new Map<ThreadId, Array<string>>();
  const childModelByThread = new Map<
    ThreadId,
    { readonly instanceId: ProviderInstanceId; readonly model: string }
  >();
  const childTasks: Array<Record<string, unknown>> = [];
  let seq = 0;

  const scope: McpThreadInvocationScope = {
    environmentId: EnvironmentId.make("env-preset-test"),
    requestNamespace: "ns-preset-test",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "sess-preset-test",
      providerInstanceId: parentModel.instanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const parentProjection = (): OrchestrationV2ThreadProjection =>
    ({
      thread: {
        id: parentThreadId,
        projectId,
        title: "Parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection: parentModel,
        runtimeMode: "full-access",
        interactionMode: "default",
        worktreePath: "/repo/preset",
        branch: "main",
        tags: [],
        lineage: input.parentLineage ?? {
          parentThreadId: null,
          rootThreadId: parentThreadId,
          parentNodeId: null,
          relationshipToParent: null,
        },
      },
      runs: [
        {
          id: parentRunId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: parentModel.instanceId,
          modelSelection: parentModel,
        },
      ],
      messages: [
        {
          id: MessageId.make("msg-parent-1"),
          role: "user",
          attachments: input.parentAttachments ?? [],
        },
      ],
      contextTransfers: [],
      subagents: childTasks,
    }) as unknown as OrchestrationV2ThreadProjection;

  const childProjection = (threadId: ThreadId): OrchestrationV2ThreadProjection =>
    ({
      thread: {
        id: threadId,
        projectId,
        title: "Child",
        tags: childTagsByThread.get(threadId) ?? [],
        modelSelection: childModelByThread.get(threadId) ?? parentModel,
      },
      runs: [],
      contextTransfers: [],
      messages: [],
      subagents: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      turnItems: [],
    }) as unknown as OrchestrationV2ThreadProjection;

  const adapterIds = input.adapterIds ?? input.providers.map((p) => p.instanceId);
  const layer = OrchestratorMcpService.layer.pipe(
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        resolveCommit: () =>
          input.headCommit !== undefined
            ? Effect.succeed({ commitSha: input.headCommit })
            : Effect.die("no git"),
        readRangeContext: () =>
          Effect.succeed({
            commitSummary: "",
            diffSummary: input.diffSummary ?? "",
            diffPatch: "",
          }),
      }),
    ),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "coop-preset-mcp-test-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        ServerSettings.layerTest({ agentPresets: [...input.presets] }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(input.providers),
          refreshInstance: () => Effect.succeed(input.providers),
          refreshWorkspaceSnapshot: () => Effect.succeed(input.providers),
        }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed(adapterIds),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({ id: projectId, workspaceRoot: "/repo/preset" } as never),
          workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadShell: (id) => Effect.succeed(input.relayShells?.get(id) ?? null),
          getThreadRecords: (id) =>
            Effect.succeed(id === parentThreadId ? parentProjection() : childProjection(id)),
          dispatch: (cmd) =>
            Effect.sync(() => {
              const rec = cmd as Record<string, unknown>;
              commands.push(rec);
              if (rec.type === "thread.tag.set" && rec.tagged === true) {
                const tid = rec.threadId as ThreadId;
                const prev = childTagsByThread.get(tid) ?? [];
                childTagsByThread.set(tid, [...prev, String(rec.tag)]);
                return { sequence: ++seq, storedEvents: [] } as never;
              }
              if (rec.type === "delegated_task.request") {
                const idx = ++seq;
                const tid = ThreadId.make(`thread-child-${idx}`);
                const taskId = NodeId.make(`node-task-${idx}`);
                const sel = rec.modelSelection as { instanceId: ProviderInstanceId; model: string };
                childModelByThread.set(tid, sel);
                const task = {
                  id: taskId,
                  threadId: parentThreadId,
                  origin: "app_owned",
                  childThreadId: tid,
                  providerInstanceId: sel.instanceId,
                  model: sel.model,
                  status: "running",
                  result: null,
                };
                childTasks.push(task);
                return {
                  sequence: idx,
                  storedEvents: [
                    { event: { type: "subagent.updated", payload: task } },
                    ...(rec.workspaceStrategy
                      ? [
                          {
                            event: {
                              type: "run.created",
                              threadId: tid,
                              payload: {
                                id: RunId.make(`run-child-${idx}`),
                                workspacePreparation: rec.workspaceStrategy,
                              },
                            },
                          },
                        ]
                      : []),
                  ],
                } as never;
              }
              return { sequence: ++seq, storedEvents: [] } as never;
            }),
        }),
      ),
    ),
  );
  return { scope, layer, commands, childTagsByThread, parentThreadId, projectId };
}

it.effect("refuses a delegation nested deeper than the limit", () =>
  Effect.gen(function* () {
    const codexId = ProviderInstanceId.make("codex");
    // The parent is itself the fourth delegated level: root <- a1 <- a2 <- a3 <- parent.
    const ancestors = ["a3", "a2", "a1", "root"].map((id) => ThreadId.make(`thread-${id}`));
    const shells = new Map(
      ancestors.map((id, index) => {
        const parentOf = ancestors[index + 1] ?? null;
        return [
          id,
          {
            id,
            lineage: {
              parentThreadId: parentOf,
              rootThreadId: ancestors[3]!,
              parentNodeId: null,
              relationshipToParent: parentOf === null ? null : ("subagent" as const),
            },
          } as unknown as OrchestrationV2ThreadShell,
        ] as const;
      }),
    );
    const harness = makeDelegateHarness({
      presets: [],
      providers: [makeProvider({ instanceId: codexId, models: ["gpt-5"] })],
      relayShells: shells,
      parentLineage: {
        parentThreadId: ancestors[0]!,
        rootThreadId: ancestors[3]!,
        parentNodeId: null,
        relationshipToParent: "subagent",
      },
    });
    yield* Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const error = yield* service
        .delegateTask(harness.scope, { task: "Go deeper", mode: "async" })
        .pipe(Effect.flip);
      assert.equal(error.code, "invalid_request");
      assert.include(error.message, `${OrchestratorMcpService.MAX_DELEGATION_DEPTH} levels`);
      assert.isFalse(harness.commands.some((c) => c.type === "delegated_task.request"));
    }).pipe(Effect.provide(harness.layer));
  }),
);

it("formats [Relay Diff Anchor] section and embeds it in mergePresetTaskPrompt", () => {
  const anchor = buildRelayDiffAnchorSection({
    relayIndex: 2,
    previousThreadId: ThreadId.make("thread-hop-1"),
    relayOriginBaseCommit: "deadbeef1234567890",
    previousHopStatus: "relay-needed (budget handoff)",
    cumulativeDiffSummary: " apps/server/src/mcp/a.ts | 10 +++++++---",
  });
  assert.include(anchor, "[Relay Diff Anchor]");
  assert.include(anchor, "deadbeef1234567890");
  assert.include(anchor, "relay-needed (budget handoff)");
  const prompt = mergePresetTaskPrompt(makePreset(), { task: "Finish patch" }, anchor);
  assert.include(prompt, "[Relay Diff Anchor]");
  assert.include(prompt, "Finish patch");
});

it.effect(
  "authorizes parent attachmentIds, tags them and maxToolCalls before release, and rejects forged cross-thread IDs",
  () =>
    Effect.gen(function* () {
      const codexId = ProviderInstanceId.make("codex");
      const parentId = ThreadId.make("thread-preset-parent");
      const validId = createAttachmentId(parentId, "png")!;
      const forgedId = createAttachmentId("other-thread", "png")!;
      const preset = makePreset({
        id: "vision-audit",
        modelSelection: { instanceId: codexId, model: "gpt-5" },
        maxToolCalls: 14,
      });
      const defaultBudgetPreset = makePreset({
        id: "default-budget",
        maxContextTokens: null,
        modelSelection: { instanceId: codexId, model: "gpt-5" },
      });
      const parentAttachments: ReadonlyArray<ChatAttachment> = [
        { type: "image", id: validId, name: "ui.png", mimeType: "image/png", sizeBytes: 4 },
        { type: "image", id: forgedId, name: "stolen.png", mimeType: "image/png", sizeBytes: 4 },
      ];
      const harness = makeDelegateHarness({
        presets: [preset, defaultBudgetPreset],
        providers: [makeProvider({ instanceId: codexId, models: ["gpt-5"] })],
        parentAttachments,
      });
      yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        NodeFS.mkdirSync(config.attachmentsDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(config.attachmentsDir, `${validId}.png`), "PNG!");
        NodeFS.writeFileSync(NodePath.join(config.attachmentsDir, `${forgedId}.png`), "PNG!");

        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const ok = yield* service.delegateTask(harness.scope, {
          task: "Inspect screenshot",
          presetId: preset.id,
          attachmentIds: [validId],
          mode: "async",
        });
        assert.isNotNull(ok.childThreadId);
        const tagIdx = harness.commands.findIndex(
          (c) =>
            c.type === "thread.tag.set" &&
            c.threadId === ok.childThreadId &&
            c.tag === formatDelegatedAttachmentIdThreadTag(validId),
        );
        const releaseIdx = harness.commands.findIndex(
          (c) => c.type === "prepared-run.release" && c.threadId === ok.childThreadId,
        );
        assert.isAbove(tagIdx, -1);
        assert.isAbove(releaseIdx, tagIdx);
        assert.includeMembers(harness.childTagsByThread.get(ok.childThreadId!) ?? [], [
          formatMaxContextTokensThreadTag(64_000),
          formatMaxTurnsFallbackThreadTag(15),
          formatMaxToolCallsThreadTag(14),
        ]);

        const defaultRes = yield* service.delegateTask(harness.scope, {
          task: "Check default budget",
          presetId: defaultBudgetPreset.id,
          mode: "async",
        });
        const tags = harness.childTagsByThread.get(defaultRes.childThreadId!) ?? [];
        assert.include(tags, formatMaxToolCallsThreadTag(DEFAULT_AGENT_PRESET_MAX_TOOL_CALLS));
        assert.notInclude(tags, formatMaxTurnsFallbackThreadTag(15));
        assert.notInclude(tags, formatMaxContextTokensThreadTag(64_000));

        const forged = yield* service
          .delegateTask(harness.scope, {
            task: "Steal attachment",
            presetId: preset.id,
            attachmentIds: [forgedId],
            mode: "async",
          })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(forged));
        if (Result.isFailure(forged)) {
          assert.equal(forged.failure.code, "invalid_request");
        }
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "preserves relayOriginBaseCommit across 3 relay hops and injects [Relay Diff Anchor]",
  () =>
    Effect.gen(function* () {
      const codexId = ProviderInstanceId.make("codex");
      const originSha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
      const relayShells = new Map<ThreadId, OrchestrationV2ThreadShell>();
      const harness = makeDelegateHarness({
        presets: [
          makePreset({
            id: "builder",
            readOnly: false,
            modelSelection: { instanceId: codexId, model: "gpt-5" },
          }),
        ],
        providers: [makeProvider({ instanceId: codexId, models: ["gpt-5"] })],
        relayShells,
        headCommit: originSha,
        diffSummary: " src/app.ts | 12 +++++++++---",
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const hop0 = yield* service.delegateTask(harness.scope, {
          task: "Hop 0 initial work",
          presetId: "builder",
          mode: "async",
        });
        assert.equal(hop0.relayOriginBaseCommit, originSha);
        assert.include(
          harness.childTagsByThread.get(hop0.childThreadId!) ?? [],
          formatRelayOriginBaseCommitThreadTag(originSha),
        );

        relayShells.set(hop0.childThreadId!, {
          id: hop0.childThreadId!,
          projectId: harness.projectId,
          deletedAt: null,
          settledAt: null,
          worktreePath: "/repo/preset",
          branch: "main",
          tags: [
            ...(harness.childTagsByThread.get(hop0.childThreadId!) ?? []),
            THREAD_TAG_RELAY_NEEDED,
          ],
          lineage: {
            parentThreadId: harness.parentThreadId,
            rootThreadId: harness.parentThreadId,
            parentNodeId: null,
            relationshipToParent: "subagent",
          },
        } as unknown as OrchestrationV2ThreadShell);

        const hop1 = yield* service.delegateTask(harness.scope, {
          task: "Hop 1 continue",
          presetId: "builder",
          continueFromThreadId: hop0.childThreadId!,
          mode: "async",
        });
        assert.equal(hop1.relayOriginBaseCommit, originSha);
        const hop1Cmd = harness.commands.filter((c) => c.type === "delegated_task.request").at(-1);
        assert.include(String(hop1Cmd?.task), "[Relay Diff Anchor]");
        assert.include(String(hop1Cmd?.task), originSha);

        relayShells.set(hop1.childThreadId!, {
          id: hop1.childThreadId!,
          projectId: harness.projectId,
          deletedAt: null,
          settledAt: null,
          worktreePath: "/repo/preset",
          branch: "main",
          tags: harness.childTagsByThread.get(hop1.childThreadId!) ?? [],
          lineage: {
            parentThreadId: harness.parentThreadId,
            rootThreadId: harness.parentThreadId,
            parentNodeId: null,
            relationshipToParent: "subagent",
          },
        } as unknown as OrchestrationV2ThreadShell);

        const hop2 = yield* service.delegateTask(harness.scope, {
          task: "Hop 2 finish",
          presetId: "builder",
          continueFromThreadId: hop1.childThreadId!,
          mode: "async",
        });
        assert.equal(hop2.relayOriginBaseCommit, originSha);
        assert.include(
          harness.childTagsByThread.get(hop2.childThreadId!) ?? [],
          formatRelayOriginBaseCommitThreadTag(originSha),
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "falls back on unavailable preset model via fallbackChain/parent/provider and tags fallback notice",
  () =>
    Effect.gen(function* () {
      const deadId = ProviderInstanceId.make("dead-provider");
      const backupId = ProviderInstanceId.make("backup-provider");
      const parentId = ProviderInstanceId.make("parent-provider");
      const fallbackPreset = makePreset({
        id: "with-chain",
        modelSelection: { instanceId: deadId, model: "missing-model" },
        fallbackChain: [{ instanceId: backupId, model: "claude-sonnet-4-5" }],
      });
      const parentFallbackPreset = makePreset({
        id: "no-chain",
        modelSelection: { instanceId: deadId, model: "missing-model" },
        fallbackChain: [],
      });
      const harness = makeDelegateHarness({
        presets: [fallbackPreset, parentFallbackPreset],
        providers: [
          makeProvider({ instanceId: deadId, models: ["other"], enabled: false }),
          makeProvider({ instanceId: backupId, models: ["claude-sonnet-4-5"] }),
          makeProvider({ instanceId: parentId, models: ["gpt-5"] }),
        ],
        parentModel: { instanceId: parentId, model: "gpt-5" },
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const res1 = yield* service.delegateTask(harness.scope, {
          task: "Audit code",
          presetId: fallbackPreset.id,
          mode: "async",
        });
        assert.equal(res1.providerInstanceId, backupId);
        assert.equal(res1.model, "claude-sonnet-4-5");
        assert.equal(
          res1.modelFallbackNotice,
          "Requested model dead-provider/missing-model unavailable; fell back to backup-provider/claude-sonnet-4-5",
        );
        const tags1 = harness.childTagsByThread.get(res1.childThreadId!) ?? [];
        assert.include(tags1, THREAD_TAG_QUOTA_FALLBACK);
        assert.include(tags1, formatQuotaFallbackModelThreadTag(`${backupId}/claude-sonnet-4-5`));
        assert.include(tags1, formatModelFallbackNoticeThreadTag(res1.modelFallbackNotice!));

        const res2 = yield* service.delegateTask(harness.scope, {
          task: "Audit via parent fallback",
          presetId: parentFallbackPreset.id,
          mode: "async",
        });
        assert.equal(res2.providerInstanceId, parentId);
        assert.equal(res2.model, "gpt-5");
        assert.include(res2.modelFallbackNotice ?? "", "fell back to parent-provider/gpt-5");
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "falls back to a vision-capable model when images are attached and fails cleanly when none exist",
  () =>
    Effect.gen(function* () {
      const textOnlyId = ProviderInstanceId.make("deepseek-inst");
      const visionId = ProviderInstanceId.make("claude-inst");
      const parentThreadId = ThreadId.make("thread-preset-parent");
      const imgId = createAttachmentId(parentThreadId, "png")!;
      const imgAttachment: ChatAttachment = {
        type: "image",
        id: imgId,
        name: "screen.png",
        mimeType: "image/png",
        sizeBytes: 4,
      };
      const textPreset = makePreset({
        id: "text-preset",
        modelSelection: { instanceId: textOnlyId, model: "deepseek-v4.1-flash" },
      });

      const withVisionHarness = makeDelegateHarness({
        presets: [textPreset],
        providers: [
          makeProvider({ instanceId: textOnlyId, models: ["deepseek-v4.1-flash"] }),
          makeProvider({ instanceId: visionId, models: ["claude-sonnet-4-5"] }),
        ],
        parentModel: { instanceId: textOnlyId, model: "deepseek-v4.1-flash" },
        parentAttachments: [imgAttachment],
      });
      yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        NodeFS.mkdirSync(config.attachmentsDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(config.attachmentsDir, `${imgId}.png`), "PNG!");
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const res = yield* service.delegateTask(withVisionHarness.scope, {
          task: "Describe UI screenshot",
          presetId: textPreset.id,
          attachmentIds: [imgId],
          mode: "async",
        });
        assert.equal(res.providerInstanceId, visionId);
        assert.equal(res.model, "claude-sonnet-4-5");
        assert.include(res.modelFallbackNotice ?? "", "fell back to claude-inst/claude-sonnet-4-5");
      }).pipe(Effect.provide(withVisionHarness.layer));

      const noVisionHarness = makeDelegateHarness({
        presets: [textPreset],
        providers: [makeProvider({ instanceId: textOnlyId, models: ["deepseek-v4.1-flash"] })],
        parentModel: { instanceId: textOnlyId, model: "deepseek-v4.1-flash" },
        parentAttachments: [imgAttachment],
      });
      yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        NodeFS.mkdirSync(config.attachmentsDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(config.attachmentsDir, `${imgId}.png`), "PNG!");
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const failed = yield* service
          .delegateTask(noVisionHarness.scope, {
            task: "Describe UI screenshot",
            presetId: textPreset.id,
            attachmentIds: [imgId],
            mode: "async",
          })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(failed));
        if (Result.isFailure(failed)) {
          assert.equal(failed.failure.code, "invalid_request");
          assert.include(failed.failure.message.toLowerCase(), "capability mismatch");
        }
      }).pipe(Effect.provide(noVisionHarness.layer));
    }),
);
