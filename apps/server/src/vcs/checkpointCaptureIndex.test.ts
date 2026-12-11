import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as CheckpointCaptureIndex from "./checkpointCaptureIndex.ts";
import type * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";

describe("checkpointCaptureIndex", () => {
  it("parses last git config value and git boolean semantics", () => {
    const stdout = [
      "core.autocrlf\nfalse",
      "core.autocrlf\ntrue",
      "core.filemode",
      "core.safecrlf\n0",
    ].join("\0");
    expect(CheckpointCaptureIndex.lastConfigValue(stdout, "core.autocrlf")).toBe("true");
    expect(CheckpointCaptureIndex.lastConfigValue(stdout, "core.filemode")).toBeNull();
    expect(CheckpointCaptureIndex.lastConfigValue(stdout, "core.missing")).toBeUndefined();

    expect(CheckpointCaptureIndex.gitBool(null)).toBe(true);
    expect(CheckpointCaptureIndex.gitBool("true")).toBe(true);
    expect(CheckpointCaptureIndex.gitBool("YES")).toBe(true);
    expect(CheckpointCaptureIndex.gitBool("0x10")).toBe(true);
    expect(CheckpointCaptureIndex.gitBool("1k")).toBe(true);
    expect(CheckpointCaptureIndex.gitBool("")).toBe(false);
    expect(CheckpointCaptureIndex.gitBool("false")).toBe(false);
    expect(CheckpointCaptureIndex.gitBool("0")).toBe(false);
    expect(CheckpointCaptureIndex.gitBool("0x0")).toBe(false);
  });

  it.live("persists, validates unchanged state, claims, and removes scope indexes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const execute: VcsDriver.VcsDriver["Service"]["execute"] = (input) =>
        vcsProcess.run({ command: "git", ...input });
      const cwd = yield* fileSystem.makeTempDirectoryScoped();

      const git = (args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
        execute({ operation: "test", cwd, args, ...(env ? { env } : {}) });

      yield* git(["init", "-b", "main"]);
      yield* git(["config", "user.name", "Test"]);
      yield* git(["config", "user.email", "test@example.com"]);
      yield* fileSystem.writeFileString(path.join(cwd, "a.txt"), "one\n");
      yield* git(["add", "a.txt"]);
      yield* git(["commit", "-m", "init"]);

      const gitCommonDir = path.resolve(
        cwd,
        (yield* git(["rev-parse", "--git-common-dir"])).stdout.trim(),
      );
      const head = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
      const captureIndexes = CheckpointCaptureIndex.make(execute, fileSystem, path);
      const checkpointRef = "refs/coop/checkpoints/thread-1/turn/1";
      const location = captureIndexes.locate({ gitCommonDir, checkpointRef, cwd });
      expect(location.directory).toContain("coop-checkpoint-indexes");

      const scratchIndex = path.join(cwd, ".git", "scratch-index");
      const env = { GIT_INDEX_FILE: scratchIndex };
      yield* git(["read-tree", head], env);
      yield* git(["add", "-A"], env);
      const tree = (yield* git(["write-tree"], env)).stdout.trim();
      const fingerprint = yield* captureIndexes.fingerprint({
        cwd,
        config: "",
        gitCommonDir,
        topLevel: cwd,
        prefix: "",
        hostEnv: {},
      });

      yield* captureIndexes.save({ location, indexFile: scratchIndex, tree, fingerprint });
      expect(
        yield* captureIndexes.unchanged({
          location,
          fingerprint: Effect.succeed(fingerprint),
          topLevel: cwd,
          prefix: "",
          excludePaths: [],
          head,
          tree,
          indexConfig: [],
        }),
      ).toBe(true);

      const claimedIndex = path.join(cwd, ".git", "claimed-index");
      const claimedTree = yield* captureIndexes.claim({
        location,
        fingerprint,
        topLevel: cwd,
        prefix: "",
        excludePaths: [],
        head,
        indexFile: claimedIndex,
        env: { GIT_INDEX_FILE: claimedIndex },
        indexConfig: [],
      });
      expect(claimedTree).toBe(tree);

      yield* captureIndexes.save({ location, indexFile: claimedIndex, tree, fingerprint });
      yield* CheckpointCaptureIndex.removeForScopes(fileSystem, path, gitCommonDir, [
        "refs/coop/checkpoints/thread-1/turn/",
      ]);
      expect(yield* fileSystem.exists(location.directory)).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
  );
});
