// @effect-diagnostics nodeBuiltinImport:off -- the fixture needs a Windows directory junction.
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import * as CacheStorage from "./CacheStorage.ts";

describe("CacheStorage", () => {
  it.effect("sizes and clears only the selected cache files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "cache-settings-" });
      const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
      const icons = path.join(paths.providerStatusCacheDir, "native-app-icons");
      const icon = path.join(icons, `${"a".repeat(64)}-128.png`);
      const unrelated = path.join(icons, "keep.png");
      const rates = path.join(paths.stateDir, "usage-model-rates.json");
      yield* fs.makeDirectory(icons, { recursive: true });
      yield* fs.makeDirectory(paths.stateDir, { recursive: true });
      yield* fs.writeFileString(icon, "icon");
      yield* fs.writeFileString(unrelated, "keep this");
      yield* fs.writeFileString(rates, "{}\n");
      yield* fs.writeFileString(paths.settingsPath, '{"settings":"keep"}');

      const service = yield* CacheStorage.CacheStorage.pipe(
        Effect.provide(
          CacheStorage.layer.pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir))),
        ),
      );
      const listed = yield* service.list;
      expect(listed).toContainEqual({
        id: "appIcons",
        directory: icons,
        bytes: 4,
        directoryAvailable: true,
      });
      expect(listed).toContainEqual({
        id: "registryIndex",
        directory: path.join(paths.providerStatusCacheDir, "acp-registry"),
        bytes: 0,
        directoryAvailable: false,
      });
      expect(yield* service.clear("appIcons")).toEqual({
        id: "appIcons",
        directory: icons,
        bytes: 0,
        directoryAvailable: true,
      });
      expect(yield* fs.exists(icon)).toBe(false);
      expect(yield* fs.readFileString(unrelated)).toBe("keep this");
      expect(yield* service.clear("modelPrices")).toMatchObject({ bytes: 0 });
      expect(yield* fs.exists(rates)).toBe(false);
      expect(yield* fs.readFileString(paths.settingsPath)).toBe('{"settings":"keep"}');
      expect(yield* service.clear("modelPrices")).toMatchObject({ bytes: 0 });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves a cache directory that redirects elsewhere untouched", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "cache-settings-" });
      const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
      const icons = path.join(paths.providerStatusCacheDir, "native-app-icons");
      const otherDirectory = path.join(baseDir, "other");
      const protectedFile = path.join(otherDirectory, `${"b".repeat(64)}-128.png`);
      yield* fs.makeDirectory(paths.providerStatusCacheDir, { recursive: true });
      yield* fs.makeDirectory(otherDirectory);
      yield* fs.writeFileString(protectedFile, "protected");
      yield* Effect.promise(() => NodeFSP.symlink(otherDirectory, icons, "junction"));

      const service = yield* CacheStorage.CacheStorage.pipe(
        Effect.provide(
          CacheStorage.layer.pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir))),
        ),
      );
      expect(yield* service.list).toContainEqual({
        id: "appIcons",
        directory: icons,
        bytes: null,
        directoryAvailable: false,
      });
      expect(yield* service.clear("appIcons").pipe(Effect.flip)).toMatchObject({
        _tag: "CacheStorageError",
      });
      expect(yield* fs.readFileString(protectedFile)).toBe("protected");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("measures scratchSessions recursively and refuses to clear it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "cache-settings-" });
      const scratchRoot = path.join(baseDir, "scratch");
      const sessionDir = path.join(scratchRoot, "2026-06-10-notes-thread1");
      const noteFile = path.join(sessionDir, "notes.md");
      yield* fs.makeDirectory(sessionDir, { recursive: true });
      yield* fs.writeFileString(noteFile, "hello world");

      const service = yield* CacheStorage.CacheStorage.pipe(
        Effect.provide(
          CacheStorage.layer.pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir))),
        ),
      );
      expect(yield* service.list).toContainEqual({
        id: "scratchSessions",
        directory: scratchRoot,
        bytes: 11,
        directoryAvailable: true,
      });
      expect(yield* service.clear("scratchSessions").pipe(Effect.flip)).toMatchObject({
        _tag: "CacheStorageError",
      });
      expect(yield* fs.readFileString(noteFile)).toBe("hello world");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
