// @effect-diagnostics nodeBuiltinImport:off - Chromium opens the active cache paths before the first event-loop turn.
import * as NodeFS from "node:fs";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const GPU_CACHE_DIRECTORIES = [
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GPUPersistentCache",
];

export const prepareGpuCaches = Effect.fn("desktop.userData.prepareGpuCaches")(function* (input: {
  readonly userDataPath: string;
  readonly electronVersion: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const markerPath = path.join(input.userDataPath, "gpu-cache-electron-version");
  const retiredPath = path.join(input.userDataPath, "retired-gpu-caches");
  const warn = (error: unknown) =>
    Effect.logWarning("could not clear stale GPU caches", { ...input, error });

  const failure = yield* Effect.sync(() => {
    try {
      let cachedVersion: string | undefined;
      try {
        cachedVersion = NodeFS.readFileSync(markerPath, "utf8").trim();
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
      if (cachedVersion === input.electronVersion) return;

      let rotation: string | undefined;
      for (const name of GPU_CACHE_DIRECTORIES) {
        const active = path.join(input.userDataPath, name);
        if (!NodeFS.existsSync(active)) continue;
        if (rotation === undefined) {
          NodeFS.mkdirSync(retiredPath, { recursive: true });
          rotation = NodeFS.mkdtempSync(path.join(retiredPath, "rotation-"));
        }
        NodeFS.renameSync(active, path.join(rotation, name));
      }
      NodeFS.mkdirSync(input.userDataPath, { recursive: true });
      NodeFS.writeFileSync(markerPath, input.electronVersion);
    } catch (error) {
      return { error };
    }
  });
  if (failure) yield* warn(failure.error);

  return fs.remove(retiredPath, { recursive: true, force: true }).pipe(Effect.catch(warn));
});
