import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@coop-code/contracts";
import * as HostProcess from "@coop-code/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import * as CursorAgentSdkProcessRunner from "./CursorAgentSdkProcessRunner.ts";
import { scrubCursorWorkerEnvironment } from "./CursorAgentSdkWorker.ts";
import {
  deserializeRunResult,
  deserializeWorkerError,
  serializeRunResult,
  serializeWorkerError,
} from "./CursorAgentSdkWorkerProtocol.ts";
import { isCursorSdkError, tagCursorSdkError } from "./sdk.ts";

const FAKE_WORKER_SCRIPT = `
const readline = require("node:readline");
const rawWrite = process.stdout.write.bind(process.stdout);
const send = (msg) => rawWrite(JSON.stringify(msg) + "\\n");
const mode = process.env.FAKE_WORKER_MODE || "ok";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.type === "open") {
    if (mode === "config-error") {
      send({
        type: "response",
        id: req.id,
        ok: false,
        error: {
          method: "agent.create",
          cause: {
            name: "ConfigurationError",
            message: "Cannot use this model: bad-model",
            sdkErrorKind: "ConfigurationError",
          },
        },
      });
      return;
    }
    rawWrite("non-json noise that must be ignored\\n");
    send({ type: "response", id: req.id, ok: true, result: { agentId: "agent-worker-1" } });
    return;
  }
  if (req.type === "send") {
    if (mode === "crash-mid-run") {
      send({ type: "response", id: req.id, ok: true, result: { runId: "run-crash", agentId: "agent-worker-1" } });
      if (req.listenBackgroundShells) {
        send({ type: "backgroundShell", sessionId: req.sessionId, event: { type: "started", id: "sh-1", pid: 4101, command: "sleep 60" } });
      }
      process.stderr.write("fatal worker boom\\n");
      process.exit(17);
      return;
    }
    send({ type: "startupPhase", sendId: req.id, phase: "plugins" });
    send({ type: "delta", sendId: req.id, update: { type: "text-delta", text: "early-" } });
    send({ type: "response", id: req.id, ok: true, result: { runId: "run-worker-1", agentId: "agent-worker-1" } });
    if (mode === "cancel") return;
    send({ type: "delta", sendId: req.id, update: { type: "text-delta", text: "late" } });
    send({
      type: "runDone",
      sendId: req.id,
      ok: true,
      result: {
        id: "run-worker-1",
        requestId: "req-1",
        status: "finished",
        result: "early-late",
        model: { id: "default" },
        durationMs: 5,
      },
    });
    return;
  }
  if (req.type === "steer") {
    send({ type: "response", id: req.id, ok: true, result: "complete_delivered" });
    return;
  }
  if (req.type === "cancel") {
    send({ type: "response", id: req.id, ok: true, result: null });
    send({
      type: "runDone",
      sendId: req.sendId,
      ok: true,
      result: { id: "run-worker-1", requestId: "req-1", status: "cancelled", model: { id: "default" }, durationMs: 2 },
    });
    return;
  }
  if (req.type === "listMessages") {
    send({ type: "response", id: req.id, ok: true, result: [{ id: "m1", role: "assistant", text: "early-late" }] });
    return;
  }
  if (req.type === "readContextUsage") {
    send({ type: "response", id: req.id, ok: true, result: { usedTokens: 120, maxTokens: 1000 } });
    return;
  }
  if (req.type === "runCheckpointed") {
    send({ type: "response", id: req.id, ok: true, result: req.runId === "run-worker-1" });
    return;
  }
  if (req.type === "rewindAfterRun" || req.type === "closeSession") {
    send({ type: "response", id: req.id, ok: true, result: null });
    return;
  }
  if (req.type === "textGenerate") {
    send({
      type: "response",
      id: req.id,
      ok: true,
      result: { id: "run-tg-1", requestId: "req-tg-1", status: "finished", result: JSON.stringify({ title: "Out of process" }), model: { id: "default" }, durationMs: 3 },
    });
    return;
  }
  if (req.type === "close") {
    send({ type: "response", id: req.id, ok: true, result: null });
    rawWrite("", () => process.exit(0));
  }
});
rl.on("close", () => process.exit(0));
`;

const openInput = {
  operation: "create" as const,
  options: { model: { id: "default" } },
  threadId: ThreadId.make("thread-worker-test"),
  providerSessionId: ProviderSessionId.make("provider-session-worker-test"),
};

describe("CursorAgentSdkWorkerProtocol", () => {
  it("preserves SDK error classification, rate limits, blocked MCP servers, and abort causes", () => {
    const configErr = tagCursorSdkError(
      new Error("Cannot use this model: mystery"),
      "ConfigurationError",
    );
    const restoredConfig = deserializeWorkerError(serializeWorkerError(configErr));
    assert.isTrue(isCursorSdkError(restoredConfig, "ConfigurationError"));
    assert.isTrue(isCursorSdkError(restoredConfig, "CursorSdkError"));
    assert.isFalse(isCursorSdkError(restoredConfig, "AuthenticationError"));

    const rateErr = Object.assign(new Error("Quota exceeded"), {
      name: "RateLimitError",
      code: "PRO_USER_USAGE_LIMIT",
      status: 429,
    });
    const restoredResult = deserializeRunResult(
      serializeRunResult({
        id: "r1",
        requestId: "req1",
        status: "error",
        model: { id: "default" },
        durationMs: 1,
        error: rateErr,
      } as never),
    );
    assert.isTrue(CursorAgentSdk.isCursorUsageLimitError(restoredResult.error));
    assert.equal(restoredResult.error?.message, "Quota exceeded");

    const blockedMcp = Object.assign(new Error("Policy rejected MCP servers"), {
      name: "InlineMcpServersBlockedError",
      servers: [{ name: "linear" }, { name: "github" }],
    });
    const wrappedBlocked = new Error("outer", { cause: blockedMcp });
    const restoredBlocked = deserializeWorkerError(serializeWorkerError(wrappedBlocked));
    assert.deepEqual(CursorAgentSdk.blockedInlineMcpServers(restoredBlocked), ["linear", "github"]);

    const abortInner = Object.assign(new Error("aborted"), { name: "AbortError" });
    const wrappedAbort = new Error("outer", { cause: abortInner });
    const restoredAbort = deserializeWorkerError(serializeWorkerError(wrappedAbort));
    assert.isTrue(CursorAgentSdk.isCursorCancellationError(restoredAbort));

    const nullProto = Object.create(null) as Record<string, unknown>;
    const restoredNullProto = deserializeWorkerError(serializeWorkerError(nullProto));
    assert.equal(restoredNullProto.message, "[Unserializable error]");
  });

  it("scrubCursorWorkerEnvironment removes ELECTRON_RUN_AS_NODE and AppImage runtime vars", () => {
    const env: NodeJS.ProcessEnv = {
      ELECTRON_RUN_AS_NODE: "1",
      APPIMAGE: "/opt/Co-op-Code.AppImage",
      APPDIR: "/tmp/.mount_coop",
      ARGV0: "/opt/Co-op-Code.AppImage",
      PATH: "/tmp/.mount_coop/usr/bin:/usr/bin",
      KEEP: "yes",
    };
    scrubCursorWorkerEnvironment(env);
    assert.isUndefined(env.ELECTRON_RUN_AS_NODE);
    assert.isUndefined(env.APPIMAGE);
    assert.isUndefined(env.APPDIR);
    assert.isUndefined(env.ARGV0);
    assert.equal(env.PATH, "/usr/bin");
    assert.equal(env.KEEP, "yes");
  });
});

describe("CursorAgentSdkProcessRunner", () => {
  const writeFakeWorker = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "coop-cursor-worker-test-" });
    const scriptPath = path.join(dir, "fake-worker.cjs");
    yield* fs.writeFileString(scriptPath, FAKE_WORKER_SCRIPT);
    return scriptPath;
  });

  it.live(
    "runs a full session out of process with ordered deltas, startup phases, and shutdown",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const scriptPath = yield* writeFakeWorker;
          const registeredPids: Array<number> = [];
          const unregisteredPids: Array<number> = [];
          const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
            resolveLaunch: Effect.succeed({
              command: yield* HostProcess.ExecutablePath,
              args: [scriptPath],
              registerProcess: (pid) => {
                registeredPids.push(pid);
                return () => unregisteredPids.push(pid);
              },
            }),
            protocolLoggerFor: () => undefined,
          });

          const session = yield* runner.open(openInput);
          assert.equal(session.agentId, "agent-worker-1");
          assert.isTrue(session.isAlive?.() ?? false);

          const phases: Array<string> = [];
          const deltas: Array<string> = [];
          const run = yield* session.send({
            message: "hello",
            onStartupPhase: (phase) => Effect.sync(() => void phases.push(phase)),
            onDelta: (update) =>
              Effect.sync(() => {
                if (update.type === "text-delta") deltas.push(update.text);
              }),
          });
          const result = yield* run.wait;
          assert.equal(result.status, "finished");
          assert.deepEqual(phases, ["plugins"]);
          assert.deepEqual(deltas, ["early-", "late"]);
          assert.deepEqual(yield* session.readContextUsage!, { usedTokens: 120, maxTokens: 1000 });
          assert.isTrue(yield* session.runCheckpointed!("run-worker-1"));
          assert.isFalse(yield* session.runCheckpointed!("other"));
          yield* session.rewindAfterRun!("run-worker-1");
          assert.equal((yield* session.listMessages).length, 1);

          const textResult = yield* runner.textGenerate!({
            prompt: "title",
            apiKey: "key",
            model: { id: "default" },
            cwd: "/tmp",
            stateRoot: "/tmp",
          });
          assert.equal(textResult.status, "finished");

          yield* session.close;
          assert.isFalse(session.isAlive?.() ?? true);
          assert.equal(registeredPids.length, 1);
          assert.deepEqual(unregisteredPids, registeredPids);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("isolates worker crashes, surfaces stderr, and synthesizes background shell end", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scriptPath = yield* writeFakeWorker;
        const terminatedCode = yield* Deferred.make<number | undefined>();
        const shellEnded = yield* Deferred.make<CursorAgentSdk.CursorBackgroundShellEvent>();
        const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
          resolveLaunch: Effect.succeed({
            command: yield* HostProcess.ExecutablePath,
            args: [scriptPath],
            env: { FAKE_WORKER_MODE: "crash-mid-run" },
          }),
          protocolLoggerFor: () => undefined,
          onWorkerTerminated: (code) => {
            Deferred.doneUnsafe(terminatedCode, Exit.succeed(code));
          },
        });

        const session = yield* runner.open(openInput);
        const run = yield* session.send({
          message: "boom",
          onBackgroundShell: (event) =>
            event.type === "ended"
              ? Deferred.succeed(shellEnded, event).pipe(Effect.asVoid)
              : Effect.void,
        });
        const exit = yield* Effect.exit(run.wait);
        assert.isTrue(Exit.isFailure(exit));
        assert.equal(yield* Deferred.await(terminatedCode), 17);
        const endedEvent = yield* Deferred.await(shellEnded);
        assert.equal(endedEvent.type, "ended");
        if (endedEvent.type === "ended") {
          assert.equal(endedEvent.id, "sh-1");
          assert.isTrue(endedEvent.stopped);
        }
        yield* session.ended!;
        assert.isFalse(session.isAlive?.() ?? true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
