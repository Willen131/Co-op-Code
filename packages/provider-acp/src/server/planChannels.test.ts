import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@coop-code/contracts";
import * as IdAllocator from "@coop-code/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@coop-code/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@coop-code/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@coop-code/provider-core/server/ProviderHost";
import { AgentScope } from "@coop-code/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import type * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2RuntimeInput,
} from "./adapter.ts";

const DRIVER = ProviderDriverKind.make("acp");
const INSTANCE_ID = ProviderInstanceId.make("acp-test");
const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
});
const modelSelection = { instanceId: INSTANCE_ID, model: "default" };

const layerTestDeps = Layer.mergeAll(
  NodeCrypto.layer,
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  Layer.succeed(AgentScope, {
    spawn: () => Effect.die("unused"),
    oomKilled: () => Effect.succeed(false),
  } as never),
  Layer.succeed(ProviderHost.ProviderHost, {
    paths: { cwd: process.cwd(), stateDir: process.cwd(), tempDir: process.cwd() },
    resolveAttachmentPath: () => null,
    resolveExtractedTextPath: () => null,
  } as never),
);

const makeFakeRuntime = (options: {
  readonly sessionId: string;
  readonly onPrompt: (
    emitUpdate: (notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>,
  ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
  readonly onActivate?: (
    sessionId: string,
    activation?: AcpSessionRuntime.AcpSessionActivationOptions,
  ) => void;
}) => {
  let updateHandler:
    | ((
        notification: EffectAcpSchema.SessionNotification,
      ) => Effect.Effect<void, EffectAcpErrors.AcpError>)
    | undefined;
  let currentSessionId = options.sessionId;
  const startResult = (sessionId: string): AcpSessionRuntime.AcpSessionRuntimeStartResult => ({
    sessionId,
    initializeResult: {
      protocolVersion: 2,
      agentCapabilities: { loadSession: true },
    },
    sessionSetupResult: { sessionId },
    modelConfigId: undefined,
  });
  const emitUpdate = (notification: EffectAcpSchema.SessionNotification) =>
    updateHandler === undefined ? Effect.void : updateHandler(notification).pipe(Effect.orDie);
  const noop = () => Effect.void;
  const unsupported = () => Effect.fail(EffectAcpErrors.AcpRequestError.methodNotFound("unused"));
  const runtime = {
    handleRequestPermission: noop,
    handleElicitation: noop,
    handleMcpConnect: noop,
    handleMcpMessage: noop,
    handleMcpDisconnect: noop,
    handleMcpNotification: noop,
    handleReadTextFile: noop,
    handleWriteTextFile: noop,
    handleCreateTerminal: noop,
    handleTerminalOutput: noop,
    handleTerminalWaitForExit: noop,
    handleTerminalKill: noop,
    handleTerminalRelease: noop,
    handleSessionUpdate: (
      handler: (
        notification: EffectAcpSchema.SessionNotification,
      ) => Effect.Effect<void, EffectAcpErrors.AcpError>,
    ) =>
      Effect.sync(() => {
        updateHandler = handler;
      }),
    handleElicitationComplete: noop,
    handleUnknownExtRequest: noop,
    handleUnknownExtNotification: noop,
    handleExtRequest: noop,
    handleExtNotification: noop,
    initialize: () => Effect.succeed(startResult(currentSessionId).initializeResult),
    start: () => Effect.succeed(startResult(currentSessionId)),
    getEvents: () => Stream.empty,
    drainEvents: Effect.void,
    getModeState: Effect.undefined,
    getConfigOptions: Effect.succeed([]),
    configOptionChanges: Stream.empty,
    loadSession: (sessionId: string, activation?: AcpSessionRuntime.AcpSessionActivationOptions) =>
      Effect.sync(() => {
        currentSessionId = sessionId;
        options.onActivate?.(sessionId, activation);
        return startResult(sessionId);
      }),
    resumeSession: (
      sessionId: string,
      activation?: AcpSessionRuntime.AcpSessionActivationOptions,
    ) =>
      Effect.sync(() => {
        currentSessionId = sessionId;
        options.onActivate?.(sessionId, activation);
        return startResult(sessionId);
      }),
    forkSession: unsupported,
    listSessions: unsupported,
    closeSession: unsupported,
    deleteSession: unsupported,
    listProviders: unsupported(),
    setProvider: unsupported,
    disableProvider: unsupported,
    logout: unsupported(),
    prompt: (
      _payload: unknown,
      promptOptions?: {
        readonly dispatched?: Deferred.Deferred<void>;
        readonly released?: Deferred.Deferred<void>;
      },
    ) =>
      Effect.gen(function* () {
        if (promptOptions?.dispatched) yield* Deferred.succeed(promptOptions.dispatched, undefined);
        const result = yield* options.onPrompt(emitUpdate);
        if (promptOptions?.released) yield* Deferred.succeed(promptOptions.released, undefined);
        return result;
      }),
    cancel: Effect.void,
    setMode: () => Effect.succeed({}),
    setSessionModel: () => Effect.succeed({}),
    setConfigOption: () => Effect.succeed({ configOptions: [] }),
  } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
  return runtime;
};

const makeTurnInput = (
  threadId: ThreadId,
  providerThread: Awaited<ReturnType<typeof Object>>,
  ordinal: number,
  now: DateTime.Utc,
): ProviderAdapter.ProviderAdapterV2TurnInput => ({
  threadId,
  runId: RunId.make(`run-${threadId}-${ordinal}`),
  attemptId: RunAttemptId.make(`attempt-${threadId}-${ordinal}`),
  rootNodeId: NodeId.make(`root-${threadId}-${ordinal}`),
  providerThread: providerThread as never,
  providerTurnOrdinal: ordinal,
  runOrdinal: ordinal,
  appThread: {
    id: threadId,
    projectId: ProjectId.make("project-acp-test"),
    title: "ACP Plan Test",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: INSTANCE_ID,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    branchPullRequest: null,
    activeOrderKey: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
    lastVisitedAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    pinOrderKey: null,
    tags: [],
  },
  modelSelection,
  runtimePolicy,
  message: {
    messageId: MessageId.make(`msg-${threadId}-${ordinal}`),
    text: "Plan the work",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
  },
});

it.effect(
  "maps native ACP plan with full replacement, isolates child plans, and merges staged task_plan inputs",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-acp-plan");
      const runtimeInputs: Array<AcpAdapterV2RuntimeInput> = [];
      const adapter = yield* makeAcpAdapterV2({
        instanceId: INSTANCE_ID,
        selfInvocation: { command: process.execPath, entrypoint: undefined },
        flavor: {
          driver: DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (input) =>
            Effect.sync(() => {
              runtimeInputs.push(input);
              return makeFakeRuntime({
                sessionId: "root-session-1",
                onPrompt: (emitUpdate) =>
                  Effect.gen(function* () {
                    yield* emitUpdate({
                      sessionId: "root-session-1",
                      update: {
                        sessionUpdate: "plan",
                        entries: [
                          { content: "Inspect code", status: "in_progress" },
                          { content: "Write tests", status: "pending" },
                        ],
                      },
                    });
                    // Child subagent session plan must NEVER leak into root plan.
                    yield* emitUpdate({
                      sessionId: "child-session-99",
                      update: {
                        sessionUpdate: "plan",
                        entries: [{ content: "Subagent secret step", status: "in_progress" }],
                      },
                    });
                    // Second root plan replaces the previous snapshot in full.
                    yield* emitUpdate({
                      sessionId: "root-session-1",
                      update: {
                        sessionUpdate: "plan",
                        entries: [{ content: "Inspect code", status: "completed" }],
                      },
                    });
                    // Staged tool_call + tool_call_update for Run mcp_coop-code_task_plan.
                    yield* emitUpdate({
                      sessionId: "root-session-1",
                      update: {
                        sessionUpdate: "tool_call",
                        toolCallId: "tc-plan-1",
                        title: "Run mcp_coop-code_task_plan",
                        kind: "other",
                        status: "in_progress",
                        rawInput: { mode: "merge" },
                      },
                    });
                    yield* emitUpdate({
                      sessionId: "root-session-1",
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: "tc-plan-1",
                        status: "completed",
                        content: [
                          {
                            type: "content",
                            content: {
                              type: "text",
                              text: JSON.stringify({
                                steps: [{ id: "1", title: "Merged step", status: "completed" }],
                              }),
                            },
                          },
                        ],
                      },
                    });
                    return { stopReason: "end_turn" };
                  }),
              });
            }),
        },
      });
      const session = yield* adapter.openSession({
        providerSessionId: ProviderSessionId.make("sess-acp-plan"),
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const eventsFiber = yield* session.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const now = yield* DateTime.now;
      yield* session.startTurn(makeTurnInput(threadId, providerThread, 1, now));
      const events = Array.from(yield* Fiber.join(eventsFiber));
      const plans = events.filter((event) => event.type === "plan.updated");
      assert.equal(plans.length, 2);
      const firstPlan = plans[0]!.plan;
      const secondPlan = plans[1]!.plan;
      assert.equal(firstPlan.id, secondPlan.id);
      assert.equal(firstPlan.kind, "todo_list");
      assert.equal(secondPlan.kind, "todo_list");
      if (firstPlan.kind === "todo_list" && secondPlan.kind === "todo_list") {
        assert.deepEqual(
          firstPlan.steps.map(({ text, status }) => ({ text, status })),
          [
            { text: "Inspect code", status: "running" },
            { text: "Write tests", status: "pending" },
          ],
        );
        assert.deepEqual(
          secondPlan.steps.map(({ text, status }) => ({ text, status })),
          [{ text: "Inspect code", status: "completed" }],
        );
      }
      const toolItems = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "dynamic_tool" &&
        event.turnItem.toolName === "coop-code.task_plan"
          ? [event.turnItem]
          : [],
      );
      assert.isAbove(toolItems.length, 0);
      assert.deepEqual(toolItems.at(-1)?.input, {
        mode: "merge",
        steps: [{ id: "1", title: "Merged step", status: "completed" }],
      });
    }).pipe(Effect.provide(layerTestDeps)),
);

it.effect("rebinds thread-scoped MCP activation options without cross-thread leakage", () =>
  Effect.gen(function* () {
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
    const threadA = ThreadId.make("thread-acp-mcp-a");
    const threadB = ThreadId.make("thread-acp-mcp-b");
    yield* mcpSessions.set({
      environmentId: EnvironmentId.make("env-1"),
      threadId: threadA,
      providerSessionId: "sess-a",
      providerInstanceId: INSTANCE_ID,
      endpoint: "http://127.0.0.1:4100/mcp/a",
      authorizationHeader: "Bearer token-a",
      browserToolsAvailable: false,
    });
    yield* mcpSessions.set({
      environmentId: EnvironmentId.make("env-1"),
      threadId: threadB,
      providerSessionId: "sess-b",
      providerInstanceId: INSTANCE_ID,
      endpoint: "http://127.0.0.1:4100/mcp/b",
      authorizationHeader: "Bearer token-b",
      browserToolsAvailable: false,
    });
    const activations: Array<{
      readonly sessionId: string;
      readonly activation: AcpSessionRuntime.AcpSessionActivationOptions | undefined;
    }> = [];
    const adapter = yield* makeAcpAdapterV2({
      instanceId: INSTANCE_ID,
      selfInvocation: { command: process.execPath, entrypoint: undefined },
      flavor: {
        driver: DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        mcpOverHttp: true,
        makeRuntime: () =>
          Effect.succeed(
            makeFakeRuntime({
              sessionId: "native-a",
              onPrompt: () => Effect.succeed({ stopReason: "end_turn" }),
              onActivate: (sessionId, activation) => {
                activations.push({ sessionId, activation });
              },
            }),
          ),
      },
    });
    const session = yield* adapter.openSession({
      providerSessionId: ProviderSessionId.make("sess-acp-mcp"),
      threadId: threadA,
      modelSelection,
      runtimePolicy,
    });
    const threadAProvider = yield* session.ensureThread({
      threadId: threadA,
      modelSelection,
      runtimePolicy,
    });
    const threadBProvider = {
      ...threadAProvider,
      appThreadId: threadB,
      nativeThreadRef: { driver: DRIVER, nativeId: "native-b", strength: "strong" as const },
    };
    yield* session.resumeThread({ providerThread: threadBProvider, modelSelection, runtimePolicy });
    assert.equal(activations.length, 1);
    assert.equal(activations[0]?.sessionId, "native-b");
    const httpServer = activations[0]?.activation?.httpMcpServers?.[0];
    assert.deepEqual(httpServer, {
      type: "http",
      name: "coop-code",
      url: "http://127.0.0.1:4100/mcp/b",
      headers: [{ name: "Authorization", value: "Bearer token-b" }],
    });
  }).pipe(Effect.provide(layerTestDeps)),
);
