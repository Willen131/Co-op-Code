import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@coop-code/contracts";
import * as McpProviderSessions from "@coop-code/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ExpertActivity from "./ExpertActivity.ts";

it.effect("authenticates an active expert turn against the current MCP credential namespace", () =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const expertActivity = yield* ExpertActivity.ExpertActivity;
    const environmentId = EnvironmentId.make("expert-activity-test");
    const providerSessionId = "mcp-credential";
    const caller: McpThreadInvocationScope = {
      environmentId,
      client: undefined,
      requestNamespace: providerSessionId,
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
      thread: { threadId, providerInstanceId: shell.providerInstanceId, providerSessionId },
    };
    yield* sessions.set({
      environmentId,
      threadId,
      providerSessionId,
      providerInstanceId: shell.providerInstanceId,
      endpoint: "http://127.0.0.1/mcp",
      authorizationHeader: "Bearer fixture",
      browserToolsAvailable: false,
    });
    const opened = yield* expertActivity.open(caller, "active");
    assert.equal(opened.threadId, threadId);
    yield* sessions.clear(threadId);
    const revoked = yield* expertActivity.open(caller, "revoked").pipe(Effect.flip);
    assert.equal(revoked.code, "cancelled");
  }).pipe(Effect.provide(expertActivityLayer)),
);

const threadId = ThreadId.make("expert-activity-thread");
const shell = liveThreadShell(threadId);
const providerThreadId = ProviderThreadId.make("runtime-provider-thread");
const runId = RunId.make("expert-activity-run");
const projection = {
  ...idleThreadProjection(shell),
  runs: [
    {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: shell.providerInstanceId,
      modelSelection: shell.modelSelection,
      providerThreadId,
      userMessageId: MessageId.make("expert-activity-message"),
      rootNodeId: NodeId.make("expert-activity-root"),
      activeAttemptId: null,
      status: "running",
      requestedAt: shell.createdAt,
      startedAt: shell.createdAt,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  ],
  providerThreads: [
    {
      id: providerThreadId,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: shell.providerInstanceId,
      providerSessionId: ProviderSessionId.make("runtime-provider-session"),
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: shell.createdAt,
      updatedAt: shell.updatedAt,
    },
  ],
} satisfies OrchestrationV2ThreadProjection;
const expertActivityLayer = ExpertActivity.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      NodeCrypto.layer,
      McpProviderSessions.layer,
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadEventSequence: () => Effect.succeed(0),
        getThreadShell: () => Effect.succeed(shell),
        getThreadRecords: () => Effect.succeed(projection),
      }),
      Layer.mock(Orchestrator.OrchestratorV2)({ streamStoredEventsFrom: () => Stream.never }),
    ),
  ),
);
