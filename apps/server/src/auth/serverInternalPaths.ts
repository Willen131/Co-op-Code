// @effect-diagnostics nodeBuiltinImport:off - Effect's realPath keeps the requested letter case.
import * as NodeFSP from "node:fs/promises";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

export const INTERNAL_ROOTS_CACHE_TTL_MS = 5_000;

export interface ServerInternalRoots {
  readonly stateDir: string;
  readonly secretsDir: string;
  readonly logsDir: string;
  readonly attachmentsDir: string;
  readonly browserArtifactsDir: string;
}

export interface ServerInternalPathChecker {
  readonly isServerInternalPath: (filePath: string) => Effect.Effect<boolean>;
  readonly getRoots: () => Effect.Effect<ServerInternalRoots>;
  readonly isCanonicalPath: (canonicalPath: string) => Effect.Effect<boolean>;
  readonly isCanonicalPathWithRoots: (canonicalPath: string, roots: ServerInternalRoots) => boolean;
  readonly canContainInternalDescendant: (
    canonicalDirectory: string,
    roots: ServerInternalRoots,
  ) => boolean;
}

// Native realpath returns the on-disk letter case; walk up to the nearest existing ancestor.
const resolveRealPath = async (path: Path.Path, value: string): Promise<string> => {
  try {
    return await NodeFSP.realpath(value);
  } catch {
    const resolved = path.resolve(value);
    const trailing: Array<string> = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      trailing.push(path.basename(current));
      try {
        return path.join(await NodeFSP.realpath(parent), ...trailing.toReversed());
      } catch {
        current = parent;
      }
    }
  }
};

const isSameOrOverlapping = (path: Path.Path, directory: string, root: string) =>
  isWithinRoot(path, directory, root) || isWithinRoot(path, root, directory);

/** Builds a cached checker for the server's own state files, which client file reads do not serve. */
export const makeServerInternalPathChecker = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  let cached: { readonly roots: ServerInternalRoots; readonly resolvedAtMs: number } | undefined;
  let inFlight: Promise<ServerInternalRoots> | undefined;

  const isFresh = (
    entry: { readonly roots: ServerInternalRoots; readonly resolvedAtMs: number } | undefined,
    now: number,
  ): entry is { readonly roots: ServerInternalRoots; readonly resolvedAtMs: number } =>
    entry !== undefined &&
    now >= entry.resolvedAtMs &&
    now - entry.resolvedAtMs < INTERNAL_ROOTS_CACHE_TTL_MS;

  // Called inside traced internal-path checks; untraced to avoid duplicate spans on hot lookups.
  const getRoots = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (isFresh(cached, now)) return cached.roots;
    let pending = inFlight;
    if (pending === undefined) {
      const created = Promise.all([
        resolveRealPath(path, config.stateDir),
        resolveRealPath(path, config.secretsDir),
        resolveRealPath(path, config.logsDir),
        resolveRealPath(path, config.attachmentsDir),
        resolveRealPath(path, config.browserArtifactsDir),
      ]).then(([stateDir, secretsDir, logsDir, attachmentsDir, browserArtifactsDir]) => ({
        stateDir,
        secretsDir,
        logsDir,
        attachmentsDir,
        browserArtifactsDir,
      }));
      pending = created.finally(() => {
        if (inFlight === pending) inFlight = undefined;
      });
      inFlight = pending;
    }
    const roots = yield* Effect.promise(() => pending);
    if (!isFresh(cached, now)) cached = { roots, resolvedAtMs: now };
    return roots;
  });

  const isCanonicalPathWithRoots = (canonicalPath: string, roots: ServerInternalRoots): boolean => {
    if (
      isWithinRoot(path, canonicalPath, roots.secretsDir) ||
      isWithinRoot(path, canonicalPath, roots.logsDir) ||
      // macOS does not resolve `/dev/fd/N`; Linux exposes open fds and process env under `/proc`.
      isWithinRoot(path, canonicalPath, "/dev/fd") ||
      isWithinRoot(path, canonicalPath, "/proc")
    ) {
      return true;
    }
    if (
      isWithinRoot(path, canonicalPath, roots.attachmentsDir) ||
      isWithinRoot(path, canonicalPath, roots.browserArtifactsDir)
    ) {
      return false;
    }
    return isWithinRoot(path, canonicalPath, roots.stateDir);
  };

  const canContainInternalDescendant = (
    canonicalDirectory: string,
    roots: ServerInternalRoots,
  ): boolean =>
    isSameOrOverlapping(path, canonicalDirectory, roots.stateDir) ||
    isSameOrOverlapping(path, canonicalDirectory, roots.secretsDir) ||
    isSameOrOverlapping(path, canonicalDirectory, roots.logsDir) ||
    isSameOrOverlapping(path, canonicalDirectory, "/dev/fd") ||
    isSameOrOverlapping(path, canonicalDirectory, "/proc");

  const isServerInternalPath = Effect.fn("ServerInternalPaths.isServerInternalPath")(function* (
    filePath: string,
  ) {
    const [file, roots] = yield* Effect.all(
      [Effect.promise(() => resolveRealPath(path, filePath)), getRoots()],
      { concurrency: "unbounded" },
    );
    return isCanonicalPathWithRoots(file, roots);
  });

  const isCanonicalPath = Effect.fn("ServerInternalPaths.isCanonicalPath")(function* (
    canonicalPath: string,
  ) {
    return isCanonicalPathWithRoots(canonicalPath, yield* getRoots());
  });

  return {
    isServerInternalPath,
    getRoots,
    isCanonicalPath,
    isCanonicalPathWithRoots,
    canContainInternalDescendant,
  } satisfies ServerInternalPathChecker;
});

/** Builds a check for the server's own state files, which client file reads do not serve. */
export const makeIsServerInternalPath = Effect.map(
  makeServerInternalPathChecker,
  (checker) => checker.isServerInternalPath,
);
