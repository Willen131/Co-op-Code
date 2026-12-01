import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { prepareGpuCaches } from "./DesktopUserData.ts";

const gpuCacheDirectories = [
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GPUPersistentCache",
];

it.effect.each([
  { profile: "written by Electron 44.10.0", marker: "44.10.0" },
  { profile: "with no recorded Electron version", marker: undefined },
])("clears GPU caches $profile once when Electron 44.10.1 starts", ({ marker }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const userDataPath = yield* fs.makeTempDirectoryScoped({ prefix: "coop-v2-gpu-cache-" });
    for (const name of gpuCacheDirectories) {
      yield* fs.makeDirectory(path.join(userDataPath, name), { recursive: true });
      yield* fs.writeFileString(path.join(userDataPath, name, "data_0"), "44.10.0 shaders");
    }
    yield* fs.makeDirectory(path.join(userDataPath, "Local Storage"), { recursive: true });
    yield* fs.writeFileString(path.join(userDataPath, "Local Storage", "LOCK"), "profile");
    yield* fs.writeFileString(path.join(userDataPath, "Local State"), "profile");
    if (marker !== undefined) {
      yield* fs.writeFileString(path.join(userDataPath, "gpu-cache-electron-version"), marker);
      const leftover = path.join(userDataPath, "retired-gpu-caches", "GPUCache");
      yield* fs.makeDirectory(leftover, { recursive: true });
      yield* fs.writeFileString(path.join(leftover, "data_0"), "older shaders");
    }

    const cleanup = yield* prepareGpuCaches({ userDataPath, electronVersion: "44.10.1" });

    const survivingCaches: Array<string> = [];
    for (const name of gpuCacheDirectories) {
      if (yield* fs.exists(path.join(userDataPath, name))) survivingCaches.push(name);
    }
    assert.deepStrictEqual(survivingCaches, []);
    assert.equal(
      yield* fs.readFileString(path.join(userDataPath, "gpu-cache-electron-version")),
      "44.10.1",
    );
    assert.equal(
      yield* fs.readFileString(path.join(userDataPath, "Local Storage", "LOCK")),
      "profile",
    );
    assert.equal(yield* fs.readFileString(path.join(userDataPath, "Local State")), "profile");

    yield* fs.makeDirectory(path.join(userDataPath, "GPUCache"));
    yield* fs.writeFileString(path.join(userDataPath, "GPUCache", "data_0"), "44.10.1 shaders");
    yield* cleanup;
    assert.isFalse(yield* fs.exists(path.join(userDataPath, "retired-gpu-caches")));
    yield* prepareGpuCaches({ userDataPath, electronVersion: "44.10.1" }).pipe(Effect.flatten);
    assert.equal(
      yield* fs.readFileString(path.join(userDataPath, "GPUCache", "data_0")),
      "44.10.1 shaders",
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps GPU caches built on the first launch of a fresh install", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const appData = yield* fs.makeTempDirectoryScoped({ prefix: "coop-v2-fresh-" });
    const userDataPath = path.join(appData, "desktop-userdata");

    yield* prepareGpuCaches({ userDataPath, electronVersion: "44.10.1" }).pipe(Effect.flatten);
    yield* fs.makeDirectory(path.join(userDataPath, "GPUCache"));
    yield* fs.writeFileString(path.join(userDataPath, "GPUCache", "data_0"), "44.10.1 shaders");
    yield* prepareGpuCaches({ userDataPath, electronVersion: "44.10.1" }).pipe(Effect.flatten);

    assert.equal(
      yield* fs.readFileString(path.join(userDataPath, "GPUCache", "data_0")),
      "44.10.1 shaders",
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("retries invalidation when the cache marker cannot be read", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const userDataPath = yield* fs.makeTempDirectoryScoped({ prefix: "coop-v2-gpu-retry-" });
    const marker = path.join(userDataPath, "gpu-cache-electron-version");
    const cache = path.join(userDataPath, "GPUCache");
    yield* fs.makeDirectory(marker);
    yield* fs.makeDirectory(cache);

    yield* prepareGpuCaches({ userDataPath, electronVersion: "44.10.1" }).pipe(Effect.flatten);
    assert.isTrue(yield* fs.exists(cache));

    yield* fs.remove(marker, { recursive: true });
    yield* prepareGpuCaches({ userDataPath, electronVersion: "44.10.1" }).pipe(Effect.flatten);
    assert.isFalse(yield* fs.exists(cache));
    assert.equal(yield* fs.readFileString(marker), "44.10.1");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
