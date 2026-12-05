// @effect-diagnostics nodeBuiltinImport:off - Effect's realPath keeps the requested letter case.
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

/** Builds a check for the server's own state files, which client file reads do not serve. */
export const makeIsServerInternalPath = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  // Native realpath returns the on-disk letter case.
  const realPath = (value: string) =>
    Effect.promise(async () => {
      try {
        return await NodeFSP.realpath(value);
      } catch {
        const resolved = path.resolve(value);
        const parent = path.dirname(resolved);
        if (parent === resolved) return resolved;
        try {
          return path.join(await NodeFSP.realpath(parent), path.basename(resolved));
        } catch {
          return resolved;
        }
      }
    });
  return Effect.fn("ServerInternalPaths.isServerInternalPath")(function* (filePath: string) {
    const [file, stateDir, secretsDir, logsDir, attachmentsDir, browserArtifactsDir] =
      yield* Effect.all(
        [
          realPath(filePath),
          realPath(config.stateDir),
          realPath(config.secretsDir),
          realPath(config.logsDir),
          realPath(config.attachmentsDir),
          realPath(config.browserArtifactsDir),
        ],
        { concurrency: "unbounded" },
      );
    if (
      isWithinRoot(path, file, secretsDir) ||
      isWithinRoot(path, file, logsDir) ||
      // macOS does not resolve `/dev/fd/N`; Linux exposes open fds and process env under `/proc`.
      isWithinRoot(path, file, "/dev/fd") ||
      isWithinRoot(path, file, "/proc")
    ) {
      return true;
    }
    if (isWithinRoot(path, file, attachmentsDir) || isWithinRoot(path, file, browserArtifactsDir)) {
      return false;
    }
    return file === stateDir || path.dirname(file) === stateDir;
  });
});
