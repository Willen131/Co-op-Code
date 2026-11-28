import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  ProjectId,
  type ProviderInteractionMode,
  ProviderInstanceId,
  type ProviderReplayEntry,
  type RuntimeMode,
  ThreadId,
} from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  OPENCODE2_HTTP_PROTOCOL,
  OpenCode2OrchestratorReplayHarness,
} from "./Adapters/OpenCode2AdapterV2.testkit.ts";
import { OPENCODE_PROVIDER } from "@coop-code/provider-opencode/testing";
import { provideDeterministicTestRuntime } from "./testkit/DeterministicRuntime.ts";
import type { OrchestratorV2ScenarioStep } from "./testkit/OrchestratorScenario.ts";
import { runOrchestratorV2ProviderReplayScenario } from "./testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@coop-code/provider-testing/replayWorkspace";
import * as IdAllocator from "@coop-code/provider-core/server/IdAllocator";

const SESSION = "ses_f148ca2deffeJcwCnRQtb0YFNX";

const FIRST_TURN_END = "first-turn-end";

const instanceId = ProviderInstanceId.make("opencode");
const bigPickle: ModelSelection = { instanceId, model: "opencode/big-pickle" };
const mimo: ModelSelection = { instanceId, model: "opencode/mimo-v2.6-flash-free" };

const out = (type: string, input?: unknown): ProviderReplayEntry => ({
  type: "expect_outbound",
  frame: input === undefined ? { type } : { type, input },
});
const reply = (operation: string, data: unknown): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: { type: "sdk.response", operation, data },
});
const event = (type: string, data: Record<string, unknown>): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: {
    type: "sdk.event",
    event: { id: `evt_${type.replaceAll(".", "")}`, created: 1, type, data },
  },
});
const labelled = (entry: ProviderReplayEntry, label: string): ProviderReplayEntry =>
  entry.type === "runtime_exit" ? entry : { ...entry, label };
/** MCP rules are last-match-wins; allow this thread after denying all Co-op Code servers. */
const mcpRules = (name: string) => [
  { action: "coop-code-*", resource: "*", effect: "deny" },
  { action: `coop-code-thread_${name}_*`, resource: "*", effect: "allow" },
];
const FULL_ACCESS = [{ action: "*", resource: "*", effect: "allow" }];

const coopRules = (name: string) => [...FULL_ACCESS, ...mcpRules(name)];

const BUILD_PATHS = [
  {
    action: "external_directory",
    resource: "/home/.local/share/opencode/tool-output/*",
    effect: "allow",
  },
];
const PLAN_PATHS = [
  ...BUILD_PATHS,
  { action: "edit", resource: "/home/.opencode/plan/*", effect: "allow" },
  { action: "external_directory", resource: "/home/.opencode/plan/*", effect: "allow" },
];
const agentInfo = (id: string, description: string, permissions: ReadonlyArray<unknown>) => ({
  id,
  name: id === "plan" ? "Plan" : "Build",
  request: { settings: {}, headers: {}, body: {} },
  description,
  mode: "primary",
  hidden: false,
  permissions,
});

const agentList = (directory: string) => ({
  location: { directory },
  data: [
    agentInfo("build", "The default agent.", [
      { action: "*", resource: "*", effect: "allow" },
      { action: "external_directory", resource: "*", effect: "ask" },
      ...BUILD_PATHS,
    ]),
    agentInfo("plan", "Read-only agent for planning.", [
      { action: "*", resource: "*", effect: "allow" },
      { action: "external_directory", resource: "*", effect: "ask" },
      ...BUILD_PATHS,
      { action: "edit", resource: "*", effect: "deny" },
      ...PLAN_PATHS.slice(BUILD_PATHS.length),
    ]),
  ],
});

const autoEditRules = (name: string) => [
  { action: "shell", resource: "*", effect: "ask" },
  { action: "edit", resource: "*", effect: "allow" },
  { action: "external_directory", resource: "*", effect: "ask" },
  ...BUILD_PATHS,
  ...mcpRules(name),
];

const planRules = (name: string) => [
  { action: "*", resource: "*", effect: "allow" },
  { action: "edit", resource: "*", effect: "deny" },
  ...PLAN_PATHS,
  ...mcpRules(name),
];

const sessionInfo = (directory: string, permissions: ReadonlyArray<unknown>, title: string) => ({
  data: {
    id: SESSION,
    title,
    projectID: "global",
    model: { id: "big-pickle", providerID: "opencode", variant: "default" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1790656601394, updated: 1790656601394 },
    location: { directory },
    permissions,
  },
});

const instructionsWritten: ReadonlyArray<ProviderReplayEntry> = [
  out("session.instructions.entry.put", { sessionID: SESSION, key: "coop-code", value: "<any>" }),
  reply("session.instructions.entry.put", null),
];

const answeredPrompt = (text: string): ReadonlyArray<ProviderReplayEntry> => [
  out("session.prompt", { sessionID: SESSION, text: "<any>" }),
  reply("session.prompt", {
    data: {
      id: `msg_user_${text}`,
      sessionID: SESSION,
      time: { created: 1790656601410 },
      type: "user",
      payload: { text: "<prompt>" },
      delivery: "steer",
    },
  }),
  event("session.text.ended", {
    sessionID: SESSION,
    assistantMessageID: `msg_assistant_${text}`,
    ordinal: 0,
    text,
  }),
  event("session.execution.succeeded", { sessionID: SESSION }),
];

/** A `/api/model` entry as 2.0.18 lists it; a known window means no re-read after a turn. */
const catalogModel = (id: string, name: string) => ({
  id,
  modelID: id,
  providerID: "opencode",
  family: id,
  name,
  compatibility: { reasoningField: "reasoning_content" },
  package: "@opencode/ai/providers/openai-compatible",
  settings: { apiKey: "public", baseURL: "https://opencode.ai/zen/v1", provider: "opencode" },
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [],
  time: { released: 1760659200000 },
  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
  status: "active",
  enabled: true,
  limit: { context: 200000, input: 160000, output: 32000 },
});
const createdSession = (
  directory: string,
  name: string,
  permissions: ReadonlyArray<unknown> = coopRules(name),

  narrows = false,
): ReadonlyArray<ProviderReplayEntry> => [
  out("event.subscribe"),
  out("model.list", "<any>"),
  reply("model.list", {
    location: { directory },
    data: [
      catalogModel("big-pickle", "Big Pickle"),
      catalogModel("mimo-v2.6-flash-free", "MiMo V2.6 Flash Free"),
    ],
  }),
  ...(narrows ? [out("agent.list", "<any>"), reply("agent.list", agentList(directory))] : []),

  out("session.create", { location: { directory }, model: "<any>", permissions, title: name }),
  reply("session.create", sessionInfo(directory, permissions, name)),
];

const threadCommands = (input: {
  readonly name: string;
  readonly worktreePath: string;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
}) => {
  const threadId = ThreadId.make(`thread:${input.name}`);
  const command = (key: string) => CommandId.make(`command:${input.name}:${key}`);
  return {
    threadId,
    create: {
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: command("create"),
      threadId,
      projectId: ProjectId.make(`project:${input.name}`),
      title: input.name,
      modelSelection: bigPickle,
      runtimeMode: input.runtimeMode ?? "full-access",
      interactionMode: input.interactionMode ?? "default",
      branch: null,
      worktreePath: input.worktreePath,
    } satisfies OrchestrationV2Command,
    message: (key: string, modelSelection: ModelSelection = bigPickle, text?: string) =>
      ({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: command(key),
        threadId,
        messageId: MessageId.make(`message:${input.name}:${key}`),
        text: text ?? `Reply with exactly: ${key}`,
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      }) satisfies OrchestrationV2Command,
    interactionMode: (key: string, interactionMode: "default" | "plan") =>
      ({
        type: "thread.interaction-mode.set",
        commandId: command(key),
        threadId,
        interactionMode,
      }) satisfies OrchestrationV2Command,
    command,
  };
};

const runScenario = (input: {
  readonly name: string;
  readonly threadId: ThreadId;
  readonly entries: ReadonlyArray<ProviderReplayEntry>;
  readonly commands: ReadonlyArray<OrchestrationV2Command>;
}) =>
  Effect.gen(function* () {
    const transcript = yield* OpenCode2OrchestratorReplayHarness.decodeTranscript({
      provider: OPENCODE_PROVIDER,
      protocol: OPENCODE2_HTTP_PROTOCOL,
      version: "2.0.18",
      scenario: input.name,
      entries: input.entries,
    });
    const steps = input.commands.flatMap((command): Array<OrchestratorV2ScenarioStep> => [
      { type: "dispatch", command },
      { type: "advance_clock", duration: "1 millis" },
      ...(command.type === "message.dispatch"
        ? [{ type: "await_thread_idle" as const, threadId: input.threadId }]
        : []),
    ]);
    const result = yield* runOrchestratorV2ProviderReplayScenario(
      { name: input.name, transcript, commands: input.commands, steps },
      OpenCode2OrchestratorReplayHarness,
    ).pipe(provideDeterministicTestRuntime);
    const projection = result.projections.get(input.threadId);
    assert.isDefined(projection);
    return projection;
  });

describe("OpenCode 2 through the orchestrator", () => {
  it.effect.each(["message", "thread settings"] as const)(
    "switches the session's model before the next prompt when changed from the %s",
    (via) =>
      Effect.gen(function* () {
        const name = `opencode2-model-switch-${via.replace(" ", "-")}`;
        const cwd = yield* checkpointWorkspace(name);
        const thread = threadCommands({ name, worktreePath: cwd });
        const projection = yield* runScenario({
          name,
          threadId: thread.threadId,
          entries: [
            ...createdSession(cwd, name),
            ...instructionsWritten,
            ...answeredPrompt("FIRST"),

            out("session.get", { sessionID: SESSION }),
            reply("session.get", sessionInfo(cwd, coopRules(name), name)),
            out("session.switchModel", {
              sessionID: SESSION,
              model: { providerID: "opencode", id: "mimo-v2.6-flash-free" },
            }),
            reply("session.switchModel", null),

            ...instructionsWritten,
            ...answeredPrompt("SECOND"),
          ],
          commands: [
            thread.create,
            thread.message("first"),
            ...(via === "thread settings"
              ? [
                  {
                    type: "thread.model-selection.set",
                    commandId: thread.command("model"),
                    threadId: thread.threadId,
                    modelSelection: mimo,
                  } satisfies OrchestrationV2Command,
                ]
              : []),
            thread.message("second", mimo),
          ],
        });
        assert.deepEqual(
          projection.runs.map((run) => [run.status, run.modelSelection.model]),
          [
            ["completed", bigPickle.model],
            ["completed", mimo.model],
          ],
        );

        assert.lengthOf(projection.providerThreads, 1);
      }),
  );

  it.effect("rewrites the session's rules when the thread's mode changes between turns", () =>
    Effect.gen(function* () {
      const name = "opencode2-mode-change";
      const cwd = yield* checkpointWorkspace(name);
      const thread = threadCommands({ name, worktreePath: cwd });
      const setMode = (key: string, runtimeMode: RuntimeMode) =>
        ({
          type: "thread.runtime-mode.set",
          commandId: thread.command(key),
          threadId: thread.threadId,
          runtimeMode,
        }) satisfies OrchestrationV2Command;
      const projection = yield* runScenario({
        name,
        threadId: thread.threadId,
        entries: [
          ...createdSession(cwd, name),
          ...instructionsWritten,
          ...answeredPrompt("FIRST"),

          out("session.get", { sessionID: SESSION }),
          reply("session.get", sessionInfo(cwd, coopRules(name), name)),
          out("agent.list", "<any>"),
          reply("agent.list", agentList(cwd)),
          out("session.update", { sessionID: SESSION, permissions: autoEditRules(name) }),
          reply("session.update", null),
          ...answeredPrompt("SECOND"),

          out("session.get", { sessionID: SESSION }),
          reply("session.get", sessionInfo(cwd, autoEditRules(name), name)),
          out("session.update", { sessionID: SESSION, permissions: coopRules(name) }),
          reply("session.update", null),
          ...answeredPrompt("THIRD"),
        ],
        commands: [
          thread.create,
          thread.message("first"),
          setMode("auto-edit", "auto-accept-edits"),
          thread.message("second"),
          setMode("full", "full-access"),
          thread.message("third"),
        ],
      });
      assert.deepEqual(
        projection.runs.map((run) => run.status),
        ["completed", "completed", "completed"],
      );
      assert.lengthOf(projection.providerThreads, 1);
    }),
  );

  it.effect("denies edits outside the plan directory in plan mode and lifts it after", () =>
    Effect.gen(function* () {
      const name = "opencode2-plan-rules";
      const cwd = yield* checkpointWorkspace(name);
      const thread = threadCommands({ name, worktreePath: cwd, interactionMode: "plan" });
      const projection = yield* runScenario({
        name,
        threadId: thread.threadId,
        entries: [
          ...createdSession(cwd, name, planRules(name), true),

          out("session.switchAgent", { sessionID: SESSION, agent: "plan" }),
          reply("session.switchAgent", null),
          ...instructionsWritten,
          ...answeredPrompt("PLANNED"),
          out("session.get", { sessionID: SESSION }),
          reply("session.get", sessionInfo(cwd, planRules(name), name)),
          out("session.update", { sessionID: SESSION, permissions: coopRules(name) }),
          reply("session.update", null),
          out("session.switchAgent", { sessionID: SESSION, agent: "build" }),
          reply("session.switchAgent", null),
          ...answeredPrompt("BUILT"),
        ],
        commands: [
          thread.create,
          thread.message("plan"),
          {
            type: "thread.interaction-mode.set",
            commandId: thread.command("default"),
            threadId: thread.threadId,
            interactionMode: "default",
          },
          thread.message("build"),
        ],
      });
      assert.deepEqual(
        projection.runs.map((run) => run.status),
        ["completed", "completed"],
      );
    }),
  );

  it.effect("never sends OpenCode a queued message that was cancelled", () =>
    Effect.gen(function* () {
      const name = "opencode2-queued-cancel";
      const cwd = yield* checkpointWorkspace(name);
      const thread = threadCommands({ name, worktreePath: cwd });
      const queued = (key: string): OrchestrationV2Command => ({
        ...thread.message(key),
        dispatchMode: { type: "queue_after_active" },
      });
      const ids = yield* IdAllocator.IdAllocatorV2;
      const run = (ordinal: number) => ids.derive.run({ threadId: thread.threadId, ordinal });

      const [first, second, third] = [thread.message("first"), queued("second"), queued("third")];
      const cancel: OrchestrationV2Command = {
        type: "queued-run.cancel",
        commandId: thread.command("cancel"),
        threadId: thread.threadId,
        runId: run(2),
      };
      const transcript = yield* OpenCode2OrchestratorReplayHarness.decodeTranscript({
        provider: OPENCODE_PROVIDER,
        protocol: OPENCODE2_HTTP_PROTOCOL,
        version: "2.0.18",
        scenario: name,
        entries: [
          ...createdSession(cwd, name),
          ...instructionsWritten,
          out("session.prompt", { sessionID: SESSION, id: "<any>", text: "<any>" }),
          reply("session.prompt", {
            data: {
              id: "msg_user_FIRST",
              sessionID: SESSION,
              time: { created: 1 },
              type: "user",
              payload: { text: "<prompt>" },
              delivery: "steer",
            },
          }),

          ...answeredPrompt("THIRD"),
        ],
      });
      const steps: Array<OrchestratorV2ScenarioStep> = [
        { type: "dispatch", command: thread.create },
        { type: "advance_clock", duration: "1 millis" },
        { type: "dispatch", command: first, await: false, key: "first" },
        { type: "await_run_steerable", threadId: thread.threadId, runId: run(1) },
        { type: "dispatch", command: second },
        { type: "dispatch", command: third },
        { type: "dispatch", command: cancel },
        { type: "await_run_status", threadId: thread.threadId, runId: run(2), status: "cancelled" },
        { type: "release_replay_gate", label: FIRST_TURN_END },
        { type: "await", key: "first" },
        { type: "await_thread_idle", threadId: thread.threadId },
      ];
      const result = yield* runOrchestratorV2ProviderReplayScenario(
        {
          name,
          transcript: {
            ...transcript,
            entries: [
              ...transcript.entries.slice(0, -4),
              labelled(
                event("session.execution.succeeded", { sessionID: SESSION }),
                FIRST_TURN_END,
              ),
              ...transcript.entries.slice(-4),
            ],
          },
          commands: [thread.create, first, second, third, cancel],
          steps,
        },
        OpenCode2OrchestratorReplayHarness,
      ).pipe(provideDeterministicTestRuntime);
      const projection = result.projections.get(thread.threadId);
      assert.isDefined(projection);
      assert.deepEqual(
        projection.runs.map((candidate) => candidate.status),
        ["completed", "cancelled", "completed"],
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, IdAllocator.layer))),
  );
});
