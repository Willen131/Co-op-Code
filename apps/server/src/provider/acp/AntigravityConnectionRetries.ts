// @effect-diagnostics nodeBuiltinImport:off -- read incremental byte ranges of the native process log.
import * as NodeFSP from "node:fs/promises";
import type { OrchestrationV2ProviderRetry } from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";

const readLog = <A>(read: () => Promise<A>) =>
  Effect.tryPromise({ try: read, catch: () => "unavailable" as const });

const retryLine =
  /^I\d{4} [\d:.]+\s+\d+ run\.go:\d+\] Run: attempt (\d+) failed \(stream reading error: [^\r\n]+\), retrying in (\d+(?:\.\d+)?)(ms|s)\r?$/;

function parseAntigravityConnectionRetry(line: string): OrchestrationV2ProviderRetry | undefined {
  const match = retryLine.exec(line);
  if (!match) return undefined;
  const attempt = Number(match[1]);
  const retryDelayMs = Math.round(Number(match[2]) * (match[3] === "s" ? 1000 : 1));
  if (!Number.isSafeInteger(attempt) || attempt < 1 || !Number.isSafeInteger(retryDelayMs))
    return undefined;
  return { attempt, retryDelayMs, maxAttempts: null };
}

export const watchAntigravityConnectionRetries = Effect.fn("Antigravity.watchConnectionRetries")(
  function* (
    profile: string,
    pid: number,
    fs: FileSystem.FileSystem,
    report: (retry: OrchestrationV2ProviderRetry) => Effect.Effect<void>,
  ) {
    const file = yield* readLog(async () => {
      const root = await antigravityProfileRoot(profile);
      if (!root) return;
      const parts = ["antigravity-acp", "log"];
      const directory = await antigravityManagedPath(root, parts, "directory");
      if (!directory) return;
      const name = (await NodeFSP.readdir(directory.path))
        .filter(
          (entry) =>
            /^acp-server-\d{8}_\d{6}-\d+\.log$/.test(entry) && entry.endsWith(`-${pid}.log`),
        )
        .sort()
        .at(-1);
      return name && (await antigravityManagedPath(root, [...parts, name], "file"));
    });
    if (!file) return;
    const handle = yield* Effect.acquireRelease(
      readLog(() => NodeFSP.open(file.path, "r")),
      (fd) => Effect.promise(() => fd.close()),
    );
    const stat = yield* readLog(() => handle.stat());
    if (stat.ino !== file.info.ino || stat.dev !== file.info.dev) return;
    let offset = file.info.size;
    let pending = "";
    const buffer = Buffer.alloc(16384);
    yield* fs.watch(file.path).pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          while (true) {
            const { bytesRead } = yield* readLog(() =>
              handle.read(buffer, 0, buffer.length, offset),
            );
            if (bytesRead === 0) break;
            offset += bytesRead;
            const lines = (pending + buffer.toString("latin1", 0, bytesRead)).split("\n");
            pending = lines.pop()!.slice(-4096);
            for (const line of lines) {
              const retry = parseAntigravityConnectionRetry(line);
              if (retry) yield* report(retry);
            }
          }
        }),
      ),
    );
  },
  Effect.scoped,
  (effect) => Effect.ignore(effect),
);
