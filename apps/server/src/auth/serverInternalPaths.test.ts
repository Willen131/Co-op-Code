// @effect-diagnostics nodeBuiltinImport:off - test spies on native realpath call counts.
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { symlinksSupported } from "@coop-code/shared/testing/symlinks";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import {
  INTERNAL_ROOTS_CACHE_TTL_MS,
  makeIsServerInternalPath,
  makeServerInternalPathChecker,
} from "./serverInternalPaths.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  return { ...actual, realpath: vi.fn(actual.realpath) };
});

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "coop-server-internal-paths-test-",
    }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

it.layer(layerTest)("serverInternalPaths", (it) => {
  describe("isServerInternalPath", () => {
    it.effect("blocks secrets, logs, top-level state files, /dev/fd, and /proc", () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const isServerInternalPath = yield* makeIsServerInternalPath;

        yield* fs.makeDirectory(config.secretsDir, { recursive: true });
        yield* fs.makeDirectory(config.logsDir, { recursive: true });
        yield* fs.makeDirectory(path.join(config.stateDir, "device", "hosts"), { recursive: true });
        yield* fs.makeDirectory(path.join(config.stateDir, "memories"), { recursive: true });

        const blockedPaths = [
          config.stateDir,
          config.dbPath,
          `${config.dbPath}-wal`,
          config.settingsPath,
          config.keybindingsConfigPath,
          config.serverRuntimeStatePath,
          config.anonymousIdPath,
          config.environmentIdPath,
          config.secretsDir,
          path.join(config.secretsDir, "token.json"),
          config.logsDir,
          path.join(config.logsDir, "server.trace.ndjson"),
          path.join(config.stateDir, "device", "hosts", "x.json"),
          path.join(config.stateDir, "memories", "x.md"),
          "/dev/fd/3",
          "/proc/self/environ",
        ];

        for (const candidate of blockedPaths) {
          expect(yield* isServerInternalPath(candidate), candidate).toBe(true);
        }
      }),
    );

    it.effect("allows scratch, worktrees, attachments, and browser-artifacts", () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const isServerInternalPath = yield* makeIsServerInternalPath;

        const scratchDir = path.join(config.baseDir, "scratch");
        yield* fs.makeDirectory(scratchDir, { recursive: true });
        yield* fs.makeDirectory(config.worktreesDir, { recursive: true });
        yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
        yield* fs.makeDirectory(config.browserArtifactsDir, { recursive: true });

        const allowedPaths = [
          scratchDir,
          path.join(scratchDir, "notes.md"),
          config.worktreesDir,
          path.join(config.worktreesDir, "wt-1", "index.ts"),
          config.attachmentsDir,
          path.join(config.attachmentsDir, "image.png"),
          config.browserArtifactsDir,
          path.join(config.browserArtifactsDir, "shot.png"),
        ];

        for (const candidate of allowedPaths) {
          expect(yield* isServerInternalPath(candidate), candidate).toBe(false);
        }
      }),
    );

    it.effect(
      "caches static config dir realpaths within TTL and re-resolves newly created dirs on expiry",
      () =>
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const checker = yield* makeServerInternalPathChecker;
          const realpathSpy = vi.mocked(NodeFSP.realpath);

          const scratchEmpty = path.join(config.baseDir, "empty-scratch");
          yield* fs.makeDirectory(scratchEmpty, { recursive: true });
          const canonicalEmpty = yield* Effect.promise(() => NodeFSP.realpath(scratchEmpty));

          // Warm cache before creating secretsDir / logsDir subdirs.
          yield* checker.getRoots();
          realpathSpy.mockClear();

          expect(yield* checker.isCanonicalPath(canonicalEmpty)).toBe(false);
          expect(realpathSpy).not.toHaveBeenCalled();

          // Repeated uncanonicalized checks only resolve the candidate, never the 5 static dirs.
          expect(yield* checker.isServerInternalPath(scratchEmpty)).toBe(false);
          expect(realpathSpy).toHaveBeenCalledTimes(1);

          // Newly created secretsDir, logsDir, and empty subdirs are blocked even before TTL expiry.
          const emptyLogsSubdir = path.join(config.logsDir, "empty-logs");
          const emptySecretsSubdir = path.join(config.secretsDir, "empty-secrets");
          yield* fs.makeDirectory(emptyLogsSubdir, { recursive: true });
          yield* fs.makeDirectory(emptySecretsSubdir, { recursive: true });

          expect(yield* checker.isServerInternalPath(config.logsDir)).toBe(true);
          expect(yield* checker.isServerInternalPath(emptyLogsSubdir)).toBe(true);
          expect(yield* checker.isServerInternalPath(config.secretsDir)).toBe(true);
          expect(yield* checker.isServerInternalPath(emptySecretsSubdir)).toBe(true);

          // Advance past TTL: roots re-resolve cleanly.
          realpathSpy.mockClear();
          yield* TestClock.adjust(`${INTERNAL_ROOTS_CACHE_TTL_MS} millis`);
          const refreshedRoots = yield* checker.getRoots();
          expect(realpathSpy.mock.calls.length).toBeGreaterThanOrEqual(5);

          expect(checker.canContainInternalDescendant(canonicalEmpty, refreshedRoots)).toBe(false);
          const canonicalBase = yield* Effect.promise(() => NodeFSP.realpath(config.baseDir));
          expect(checker.canContainInternalDescendant(canonicalBase, refreshedRoots)).toBe(true);
        }).pipe(
          Effect.provide(
            ServerConfig.ServerConfig.layerTest(process.cwd(), {
              prefix: "coop-server-internal-paths-ttl-",
            }),
          ),
        ),
    );

    it.effect.skipIf(!symlinksSupported)(
      "re-resolves symlinked secretsDir created after initial cache fill on TTL expiry",
      () =>
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const checker = yield* makeServerInternalPathChecker;

          // Populate cache while secretsDir does not exist yet.
          yield* checker.getRoots();

          const realSecretsTarget = yield* fs.makeTempDirectoryScoped({
            prefix: "coop-real-secrets-",
          });
          const secretFile = path.join(realSecretsTarget, "token.json");
          yield* fs.writeFileString(secretFile, "{}");
          yield* fs.remove(config.secretsDir, { recursive: true, force: true });
          yield* fs.symlink(realSecretsTarget, config.secretsDir);

          yield* TestClock.adjust(`${INTERNAL_ROOTS_CACHE_TTL_MS} millis`);
          expect(yield* checker.isServerInternalPath(secretFile)).toBe(true);
        }).pipe(
          Effect.provide(
            ServerConfig.ServerConfig.layerTest(process.cwd(), {
              prefix: "coop-server-internal-paths-symlink-ttl-",
            }),
          ),
        ),
    );
  });
});
