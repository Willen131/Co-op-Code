import { assert } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's temporary directory cleanup cannot retry on Windows.
import * as NodeFSP from "node:fs/promises";

export const makeSettingsTempDirectory = Effect.fn("makeSettingsTempDirectory")(function* (
  prefix: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.acquireRelease(fs.makeTempDirectory({ prefix }), (directory) =>
    Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true, maxRetries: 3 })),
  );
});

export const settingsFileLink = Effect.fn("settingsFileLink")(function* (
  link: string,
  target: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const linked = yield* fs.symlink(target, link).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => error.reason._tag === "PermissionDenied",
      () => Effect.succeed(false),
    ),
  );
  if (linked) {
    const originalTarget = yield* fs.readLink(link);
    assert.equal(path.normalize(originalTarget), path.normalize(target));
    return { fs, intact: fs.readLink(link).pipe(Effect.map((value) => value === originalTarget)) };
  }

  // Windows can deny symlink creation. Keep the real rename and check that it spares the link path.
  const marker = "settings link fixture";
  yield* fs.writeFileString(link, marker);
  return {
    fs: FileSystem.FileSystem.of({
      ...fs,
      readLink: (candidate) =>
        candidate === path.resolve(link) ? Effect.succeed(target) : fs.readLink(candidate),
    }),
    intact: fs.readFileString(link).pipe(Effect.map((value) => value === marker)),
  };
});
