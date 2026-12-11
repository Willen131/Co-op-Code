// @effect-diagnostics nodeBuiltinImport:off globalDateInEffect:off globalDate:off globalTimersInEffect:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { OrchestratorMcpFailure } from "@coop-code/contracts";
import * as Effect from "effect/Effect";

import { isPathInsideDir } from "../../../orchestration-v2/ReadOnlyGuard.ts";

const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
const MAX_EXEC_TIMEOUT_MS = 300_000;
const MAX_CAPTURED_BYTES = 2 * 1024 * 1024;

export interface SmartExecRunResult {
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly rawOutput: string;
}

export function resolveLockedWorkspaceCwd(
  workspaceRoot: string,
  requestedCwd?: string,
): Effect.Effect<string, OrchestratorMcpFailure> {
  return Effect.try({
    try: () => {
      const realpath = NodeFS.realpathSync.native ?? NodeFS.realpathSync;
      const realRoot = realpath(NodePath.resolve(workspaceRoot));
      const candidate =
        requestedCwd && requestedCwd.trim().length > 0
          ? NodePath.resolve(realRoot, requestedCwd.trim())
          : realRoot;
      const realCandidate = realpath(candidate);
      if (!isPathInsideDir(realCandidate, realRoot)) {
        throw new Error(`Requested cwd "${requestedCwd}" escapes workspace root.`);
      }
      if (!NodeFS.statSync(realCandidate).isDirectory()) {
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
}

function killProcessTree(pid: number | undefined): void {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return;
  if (NodePath.sep === "\\") {
    try {
      const killer = NodeChildProcess.spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

export function runWorkspaceCommand(input: {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs?: number | undefined;
}): Effect.Effect<SmartExecRunResult, OrchestratorMcpFailure> {
  const trimmed = input.command.trim();
  if (trimmed.length === 0) {
    return Effect.fail(
      new OrchestratorMcpFailure({ code: "invalid_request", message: "Command cannot be empty." }),
    );
  }
  const timeoutMs = Math.min(
    MAX_EXEC_TIMEOUT_MS,
    Math.max(500, Math.floor(input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS)),
  );
  return Effect.callback<SmartExecRunResult, OrchestratorMcpFailure>((resume) => {
    const startedAt = Date.now();
    const isWin = NodePath.sep === "\\";
    const child = NodeChildProcess.spawn(trimmed, {
      cwd: input.cwd,
      shell: true,
      detached: !isWin,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Array<Buffer> = [];
    let capturedBytes = 0;
    let timedOut = false;
    let settled = false;

    const appendChunk = (chunk: Buffer) => {
      if (capturedBytes >= MAX_CAPTURED_BYTES) return;
      const remaining = MAX_CAPTURED_BYTES - capturedBytes;
      chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
      capturedBytes += Math.min(chunk.length, remaining);
    };
    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const rawOutput = Buffer.concat(chunks).toString("utf8");
      resume(
        Effect.succeed({
          exitCode,
          timedOut,
          durationMs: Math.max(0, Date.now() - startedAt),
          rawOutput,
        }),
      );
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
    }, timeoutMs);
    timer.unref();

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resume(
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `Failed to execute command: ${err.message}`,
          }),
        ),
      );
    });
    child.once("close", (code) => finish(timedOut ? 124 : (code ?? 1)));

    return Effect.sync(() => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        killProcessTree(child.pid);
      }
    });
  });
}
