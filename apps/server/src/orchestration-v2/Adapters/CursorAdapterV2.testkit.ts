import * as HostProcess from "@coop-code/shared/HostProcess";
import type { InteractionUpdate, RunResult } from "@cursor/sdk";

import {
  ProviderReplayEntry,
  ProviderSessionId,
  ThreadId,
  type ModelSelection,
} from "@coop-code/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import * as Schema from "effect/Schema";

import { ProviderAdapterDriverCreateError } from "@coop-code/provider-core/server/adapterDriver";

import * as CursorAgentSdk from "@coop-code/provider-cursor/server/CursorAgentSdk";
import {
  cursorSdkModelSelection,
  makeCursorAgentOptions,
} from "@coop-code/provider-cursor/testing";
import type * as ProviderAdapter from "@coop-code/provider-core/server/ProviderAdapter";
import type { RuntimePolicyV2Override } from "../RuntimePolicy.ts";

const CursorAgentSdkReplayTranscript = Schema.Struct({
  provider: Schema.Literal(CursorAgentSdk.CURSOR_PROVIDER),
  protocol: Schema.Literal(CursorAgentSdk.CURSOR_AGENT_SDK_PROTOCOL),
  version: Schema.String,
  scenario: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  entries: Schema.Array(ProviderReplayEntry),
});
export type CursorAgentSdkReplayTranscript = typeof CursorAgentSdkReplayTranscript.Type;

export class CursorReplayTranscriptDecodeError extends Schema.TaggedError<CursorReplayTranscriptDecodeError>()(
  "CursorReplayTranscriptDecodeError",
  {
    driver: Schema.optional(Schema.String),
    protocol: Schema.optional(Schema.String),
    scenario: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to decode Cursor Agent SDK replay transcript for scenario ${this.scenario ?? "<unknown>"}.`;
  }
}

export class CursorReplayExhaustedError extends Schema.TaggedError<CursorReplayExhaustedError>()(
  "CursorReplayExhaustedError",
  {
    scenario: Schema.String,
    cursor: Schema.Number,
    actual: Schema.Unknown,
  },
) {
  override get message(): string {
    return `Cursor Agent SDK replay transcript exhausted at cursor ${this.cursor} in scenario ${this.scenario}.`;
  }
}

export class CursorReplayFrameMismatchError extends Schema.TaggedError<CursorReplayFrameMismatchError>()(
  "CursorReplayFrameMismatchError",
  {
    scenario: Schema.String,
    cursor: Schema.Number,
    expected: Schema.Unknown,
    actual: Schema.Unknown,
  },
) {
  override get message(): string {
    return `Cursor Agent SDK replay frame mismatch at cursor ${this.cursor} in scenario ${this.scenario}.`;
  }
}

export class CursorReplayIncompleteError extends Schema.TaggedError<CursorReplayIncompleteError>()(
  "CursorReplayIncompleteError",
  {
    scenario: Schema.String,
    cursor: Schema.Number,
    remaining: Schema.Number,
  },
) {
  override get message(): string {
    return `Cursor Agent SDK replay ended with ${this.remaining} unconsumed entries in scenario ${this.scenario}.`;
  }
}

export class CursorReplayRuntimeError extends Schema.TaggedError<CursorReplayRuntimeError>()(
  "CursorReplayRuntimeError",
  {
    scenario: Schema.String,
    cursor: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Cursor Agent SDK replay failed at cursor ${this.cursor} in scenario ${this.scenario}.`;
  }
}

export const CursorAgentSdkReplayError = Schema.Union([
  CursorReplayTranscriptDecodeError,
  CursorReplayExhaustedError,
  CursorReplayFrameMismatchError,
  CursorReplayIncompleteError,
  CursorReplayRuntimeError,
]);
export type CursorAgentSdkReplayError = typeof CursorAgentSdkReplayError.Type;

export const CursorOrchestratorReplayHarnessError = Schema.Union([
  CursorAgentSdkReplayError,
  ProviderAdapterDriverCreateError,
]);
export type CursorOrchestratorReplayHarnessError = typeof CursorOrchestratorReplayHarnessError.Type;

type CursorProtocolPayload = CursorAgentSdk.CursorAgentSdkProtocolLogEvent["payload"];

function sanitizeReplayText(
  text: string,
  replacements: ReadonlyArray<readonly [string, string]>,
): string {
  return replacements.reduce(
    (current, [from, to]) => (from.length === 0 ? current : current.replaceAll(from, to)),
    text,
  );
}

function sanitizeReplayValue(
  value: unknown,
  replacements: ReadonlyArray<readonly [string, string]>,
): unknown {
  if (typeof value === "string") {
    return sanitizeReplayText(value, replacements);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeReplayValue(entry, replacements));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      sanitizeReplayText(key, replacements),
      sanitizeReplayValue(entry, replacements),
    ]),
  );
}

function serializeCursorRecordingError(cause: unknown): unknown {
  if (typeof cause !== "object" || cause === null) {
    return cause;
  }
  return {
    name: typeof Reflect.get(cause, "name") === "string" ? Reflect.get(cause, "name") : "Error",
    message:
      typeof Reflect.get(cause, "message") === "string"
        ? Reflect.get(cause, "message")
        : String(cause),
  };
}

function recordingRuntimePolicy(input: {
  readonly cwd: string;
  readonly interactionMode: "default" | "plan";
  readonly override?: Pick<RuntimePolicyV2Override, "approvalPolicy" | "sandboxPolicy">;
}): ProviderAdapter.ProviderAdapterV2RuntimePolicy {
  return {
    runtimeMode: "full-access",
    interactionMode: input.interactionMode,
    cwd: input.cwd,
    approvalPolicy: input.override?.approvalPolicy ?? "never",
    sandboxPolicy: input.override?.sandboxPolicy ?? {
      type: "dangerFullAccess",
      networkAccess: true,
    },
  };
}

class CursorReplayRecordingError extends Schema.TaggedError<CursorReplayRecordingError>()(
  "CursorReplayRecordingError",
  {
    scenario: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Cursor Agent SDK replay recording failed in scenario ${this.scenario}: ${this.reason}`;
  }
}

interface CursorReplayRecordingInput {
  readonly scenario: string;
  readonly prompts: ReadonlyArray<string>;
  readonly transcriptPrompts?: ReadonlyArray<string>;
  readonly modelSelection: ModelSelection;
  readonly cwd: string;
  readonly transcriptCwd?: string;
  readonly interactionMode?: "default" | "plan";
  readonly runtimePolicyOverride?: Pick<
    RuntimePolicyV2Override,
    "approvalPolicy" | "sandboxPolicy"
  >;
  readonly apiKey?: string;
  readonly interruptAfterToolStart?: boolean;
  readonly interruptAfterRunStartPromptIndex?: number;
  readonly steerAfterRunStartPromptIndex?: number;
  readonly restartBeforePromptIndex?: number;
}

export const recordCursorAgentSdkReplayTranscript = Effect.fn(
  "recordCursorAgentSdkReplayTranscript",
)(function* (input: CursorReplayRecordingInput) {
  const invalid = (reason: string) =>
    new CursorReplayRecordingError({ scenario: input.scenario, reason });
  const outsidePrompts = (index: number | undefined) =>
    index !== undefined && (index < 0 || index >= input.prompts.length);
  if (
    input.transcriptPrompts !== undefined &&
    input.transcriptPrompts.length !== input.prompts.length
  ) {
    return yield* invalid("Cursor transcript prompts must match the runtime prompt count.");
  }
  if (input.interruptAfterToolStart === true && input.prompts.length !== 1) {
    return yield* invalid("Cursor interrupt recordings require exactly one prompt.");
  }
  if (
    input.interruptAfterToolStart === true &&
    input.interruptAfterRunStartPromptIndex !== undefined
  ) {
    return yield* invalid("Cursor recordings cannot use both interrupt triggers.");
  }
  if (outsidePrompts(input.interruptAfterRunStartPromptIndex)) {
    return yield* invalid("Cursor interrupt prompt index is outside the prompt list.");
  }
  if (outsidePrompts(input.restartBeforePromptIndex)) {
    return yield* invalid("Cursor restart prompt index is outside the prompt list.");
  }

  const entries: Array<ProviderReplayEntry> = [];
  const interactionMode = input.interactionMode ?? "default";
  const threadId = ThreadId.make("thread:cursor-replay");
  const options = makeCursorAgentOptions({
    ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
    modelSelection: input.modelSelection,
    runtimePolicy: recordingRuntimePolicy({
      cwd: input.cwd,
      interactionMode,
      ...(input.runtimePolicyOverride === undefined
        ? {}
        : { override: input.runtimePolicyOverride }),
    }),
    threadId,
    mcpSession: undefined,
    platform: yield* HostProcess.Platform,
  });
  const sendOptions = {
    model: cursorSdkModelSelection(input.modelSelection),
    mode: interactionMode === "plan" ? "plan" : "agent",
  } as const;
  // Agents search parent directories too; normalize the recording host's temp layout.
  const replacements: ReadonlyArray<readonly [string, string]> = [
    [input.cwd, input.transcriptCwd ?? `/tmp/cursor-replay-${input.scenario}`],
    [input.cwd.slice(0, input.cwd.lastIndexOf("/")), "/tmp"],
  ];
  let runsStarted = 0;
  let resuming = false;

  const frameLabel = (frame: CursorProtocolPayload): string => {
    const beforeNextPrompt = `before-prompt-${runsStarted + 1}`;
    switch (frame.type) {
      case "agent.open":
        return resuming ? `agent.resume:${beforeNextPrompt}` : "agent.open";
      case "agent.opened":
        return resuming ? `agent.resumed:${beforeNextPrompt}` : "agent.opened";
      case "agent.close":
        return runsStarted < input.prompts.length
          ? `agent.close:${beforeNextPrompt}`
          : "agent.close";
      case "interaction.update":
        return frame.update.type;
      default:
        return `${frame.type}:${runsStarted}`;
    }
  };

  const transcriptFrame = (frame: CursorProtocolPayload): CursorProtocolPayload => {
    switch (frame.type) {
      case "run.start":
        return { ...frame, message: input.transcriptPrompts?.[runsStarted - 1] ?? frame.message };
      case "interaction.update":
        return {
          ...frame,
          update: sanitizeReplayValue(frame.update, replacements) as InteractionUpdate,
        };
      case "run.completed":
        return { ...frame, result: sanitizeReplayValue(frame.result, replacements) as RunResult };
      default:
        return frame;
    }
  };

  // Hold frames after tool-call-started until run.cancel. Append without waiting because updates can arrive during send.
  let awaitingToolStart = input.interruptAfterToolStart === true;
  let heldUntilCancel: Array<ProviderReplayEntry> | undefined;

  const recordFrame = (event: CursorAgentSdk.CursorAgentSdkProtocolLogEvent) =>
    Effect.sync(() => {
      const frame = event.payload;
      if (frame.type === "agent.open") {
        resuming = frame.operation === "resume";
      }
      if (frame.type === "run.start") {
        runsStarted += 1;
      }
      const entry: ProviderReplayEntry = {
        type: event.direction === "outgoing" ? "expect_outbound" : "emit_inbound",
        label: frameLabel(frame),
        frame: transcriptFrame(frame),
      };
      if (heldUntilCancel !== undefined && frame.type !== "run.cancel") {
        heldUntilCancel.push(entry);
        return;
      }
      entries.push(entry);
      if (frame.type === "run.cancel" && heldUntilCancel !== undefined) {
        entries.push(...heldUntilCancel);
        heldUntilCancel = undefined;
      }
      if (
        awaitingToolStart &&
        frame.type === "interaction.update" &&
        frame.update.type === "tool-call-started"
      ) {
        awaitingToolStart = false;
        heldUntilCancel = [];
      }
    });
  const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => recordFrame);

  const awaitSignal = (signal: Deferred.Deferred<void>, description: string) =>
    Deferred.await(signal).pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () => Effect.fail(invalid(`Timed out waiting for ${description}.`)),
      }),
    );

  const runPrompt = Effect.fnUntraced(function* (
    session: CursorAgentSdk.CursorAgentSdkSession,
    prompt: string,
    index: number,
  ) {
    if (
      input.steerAfterRunStartPromptIndex !== undefined &&
      index === input.steerAfterRunStartPromptIndex + 1
    )
      return;
    const interruptAfterRunStart = input.interruptAfterRunStartPromptIndex === index;
    const firstUpdate = yield* Deferred.make<void>();
    const toolStarted = yield* Deferred.make<void>();
    const cancelSent = yield* Deferred.make<void>();
    let sent = false;
    const run = yield* session.send({
      message: prompt,
      options: sendOptions,
      onDelta: (update) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(firstUpdate, undefined);
          if (input.interruptAfterToolStart !== true || update.type !== "tool-call-started") {
            return;
          }
          const first = yield* Deferred.succeed(toolStarted, undefined);
          if (first && sent) {
            yield* Deferred.await(cancelSent);
          }
        }),
    });
    sent = true;
    const waiting = yield* run.wait.pipe(Effect.forkChild({ startImmediately: true }));
    if (input.steerAfterRunStartPromptIndex === index) {
      yield* awaitSignal(firstUpdate, "Cursor SDK activity before steering");
      const steerText = input.prompts[index + 1];
      if (run.steer === undefined || steerText === undefined)
        return yield* invalid("Steering requires a following prompt and Run.steer.");
      const outcome = yield* run.steer(steerText);
      if (outcome !== "complete_delivered")
        return yield* invalid("The running turn did not accept the steer.");
    }
    if (interruptAfterRunStart) {
      yield* awaitSignal(firstUpdate, "Cursor SDK run activity before interrupt");
      yield* run.cancel;
    }
    if (input.interruptAfterToolStart === true) {
      yield* awaitSignal(toolStarted, "Cursor SDK tool-call-started before interrupt");
      // Synchronous tool-call-started cancellation crashes @cursor/sdk with AbortError (1.0.22, 1.0.31, 1.0.32); defer 10 ms.
      yield* Effect.sleep("10 millis");
      const cancelling = yield* run.cancel.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(cancelSent, undefined);
      yield* Fiber.join(cancelling);
    }
    yield* Fiber.join(waiting).pipe(
      Effect.catchIf(
        (error) =>
          (input.interruptAfterToolStart === true || interruptAfterRunStart) &&
          CursorAgentSdk.isCursorCancellationError(error.cause),
        (error) =>
          Effect.sync(() => {
            entries.push({
              type: "runtime_exit",
              status: "cancelled",
              error: serializeCursorRecordingError(error.cause),
            });
          }),
      ),
    );
  });

  const runPrompts = (session: CursorAgentSdk.CursorAgentSdkSession, from: number, to: number) =>
    Effect.forEach(
      input.prompts.slice(from, to),
      (prompt, offset) => runPrompt(session, prompt, from + offset),
      { discard: true },
    );

  const withAgent = <A, E>(
    open:
      | { readonly operation: "create" }
      | { readonly operation: "resume"; readonly agentId: string },
    use: (session: CursorAgentSdk.CursorAgentSdkSession) => Effect.Effect<A, E>,
  ) =>
    Effect.acquireUseRelease(
      runner.open({
        ...open,
        options,
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session:cursor-replay"),
      }),
      use,
      (session) => session.close,
    );

  const restartAt = input.restartBeforePromptIndex ?? input.prompts.length;
  const nativeAgentId = yield* withAgent({ operation: "create" }, (session) =>
    runPrompts(session, 0, restartAt).pipe(Effect.as(session.agentId)),
  );
  if (restartAt < input.prompts.length) {
    yield* withAgent({ operation: "resume", agentId: nativeAgentId }, (session) =>
      runPrompts(session, restartAt, input.prompts.length),
    );
  }

  return {
    provider: CursorAgentSdk.CURSOR_PROVIDER,
    protocol: CursorAgentSdk.CURSOR_AGENT_SDK_PROTOCOL,
    version: "1",
    scenario: input.scenario,
    metadata: {
      generatedBy: "recordCursorAgentSdkReplayTranscript",
      nativeAgentId,
    },
    entries,
  } satisfies CursorAgentSdkReplayTranscript;
});
