// @effect-diagnostics nodeBuiltinImport:off globalDateInEffect:off globalDate:off globalTimersInEffect:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { OrchestratorMcpFailure } from "@coop-code/contracts";
import * as HostProcess from "@coop-code/shared/HostProcess";
import { isWithinRoot } from "@coop-code/shared/skillFiles";
import * as Effect from "effect/Effect";

import * as SpawnWorker from "../../../process/SpawnWorker.ts";

const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
const MAX_EXEC_TIMEOUT_MS = 300_000;
const MAX_CAPTURED_BYTES = 2 * 1024 * 1024;
const PIPE_CLOSE_GRACE_MS = 2_500;

export interface SmartExecRunResult {
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly rawOutput: string;
}

export const resolveLockedWorkspaceCwd = Effect.fn("TokenDiet.resolveLockedWorkspaceCwd")(function (
  workspaceRoot: string,
  requestedCwd?: string,
): Effect.Effect<string, OrchestratorMcpFailure> {
  return Effect.tryPromise({
    try: async () => {
      const realRoot = await NodeFSP.realpath(NodePath.resolve(workspaceRoot));
      const candidate =
        requestedCwd && requestedCwd.trim().length > 0
          ? NodePath.resolve(realRoot, requestedCwd.trim())
          : realRoot;
      const realCandidate = candidate === realRoot ? realRoot : await NodeFSP.realpath(candidate);
      if (
        !isWithinRoot(
          NodePath,
          NodePath.toNamespacedPath(realCandidate),
          NodePath.toNamespacedPath(realRoot),
        )
      ) {
        throw new Error(`Requested cwd "${requestedCwd}" escapes workspace root.`);
      }
      if (!(await NodeFSP.stat(realCandidate)).isDirectory()) {
        throw new Error(`Requested cwd "${requestedCwd}" is not a directory.`);
      }
      return realCandidate;
    },
    catch: (error) =>
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: error instanceof Error ? error.message : String(error),
      }),
  });
});

function killProcessGroup(pid: number | undefined): void {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

export const runWorkspaceCommand = Effect.fn("TokenDiet.runWorkspaceCommand")(function* (input: {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs?: number | undefined;
}): Effect.fn.Return<SmartExecRunResult, OrchestratorMcpFailure> {
  const trimmed = input.command.trim();
  if (trimmed.length === 0) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Command cannot be empty.",
    });
  }
  const timeoutMs = Math.min(
    MAX_EXEC_TIMEOUT_MS,
    Math.max(500, Math.floor(input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS)),
  );
  const isWindows = (yield* HostProcess.Platform) === "win32";
  return yield* Effect.callback<SmartExecRunResult, OrchestratorMcpFailure>((resume) => {
    const startedAt = Date.now();
    const options = { cwd: input.cwd, shell: true, windowsHide: true };
    const child = isWindows
      ? SpawnWorker.spawnPiped(trimmed, [], options)
      : NodeChildProcess.spawn(trimmed, {
          ...options,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
    const ignoreStreamError = () => {};
    child.stdin?.on("error", ignoreStreamError);
    child.stdout.on("error", ignoreStreamError);
    child.stderr.on("error", ignoreStreamError);
    child.stdin?.end();
    const killProcessTree = () => (isWindows ? child.kill() : killProcessGroup(child.pid));
    const chunks: Array<Buffer> = [];
    let capturedBytes = 0;
    let timedOut = false;
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;

    const appendChunk = (chunk: Buffer) => {
      if (capturedBytes >= MAX_CAPTURED_BYTES) return;
      const remaining = MAX_CAPTURED_BYTES - capturedBytes;
      chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
      capturedBytes += Math.min(chunk.length, remaining);
    };
    child.stdout.on("data", appendChunk);
    child.stderr.on("data", appendChunk);

    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      child.off("close", finish);
      child.off("error", onError);
      // Retain a no-op error listener so late worker/child errors after cleanup never crash Node.
      child.on("error", ignoreStreamError);
      child.stdout.off("data", appendChunk);
      child.stderr.off("data", appendChunk);
      child.stdout.destroy();
      child.stderr.destroy();
    };

    function finish(code: number | null) {
      if (settled) return;
      cleanup();
      const rawOutput = Buffer.concat(chunks).toString("utf8");
      resume(
        Effect.succeed({
          exitCode: timedOut ? 124 : (code ?? 1),
          timedOut,
          durationMs: Math.max(0, Date.now() - startedAt),
          rawOutput,
        }),
      );
    }

    function onError(err: Error) {
      if (settled) return;
      if (timedOut) return finish(null);
      cleanup();
      resume(
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `Failed to execute command: ${err.message}`,
          }),
        ),
      );
    }

    const timer = setTimeout(() => {
      timedOut = true;
      // @effect-diagnostics-next-line globalTimers:off -- Bound open pipes in the native child callback.
      graceTimer = setTimeout(() => finish(null), PIPE_CLOSE_GRACE_MS);
      graceTimer.unref();
      killProcessTree();
    }, timeoutMs);
    timer.unref();
    child.once("error", onError);
    child.once("close", finish);

    return Effect.sync(() => {
      if (settled) return;
      cleanup();
      if (!timedOut) killProcessTree();
    });
  });
});
