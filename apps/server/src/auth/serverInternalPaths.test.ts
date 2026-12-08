import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { makeIsServerInternalPath } from "./serverInternalPaths.ts";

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
  });
});
