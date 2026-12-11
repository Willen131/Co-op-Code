import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";

import { ProjectId, ThreadId } from "@coop-code/contracts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "coop-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "coop/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              resolve: () => Effect.succeed({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
            }),
          ),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "coop-ref-named-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("reads no HEAD path from a removed worktree without spawning Git", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "coop-removed-wt-" });
      const removed = `${parent}/removed`;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      assert.strictEqual(yield* workflow.headPath(removed), null);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({})),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provide(
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              execute: (input) => Effect.die(`spawned Git in ${input.cwd}`),
            }),
          ),
        ),
      ),
    ),
  );

  it.effect("blocks switchRef while an active thread is running in the shared checkout", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const error = yield* workflow
        .switchRef({ cwd: "/repo", refName: "feature" })
        .pipe(Effect.flip);
      assert.include(error.detail, "'busy thread'");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          GitWorkflowService.layer.pipe(
            Layer.provide(
              Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
                resolve: () =>
                  Effect.succeed({
                    kind: "git",
                    repository: { rootPath: "/repo" },
                  } as VcsDriverRegistry.VcsDriverHandle),
                detect: () =>
                  Effect.succeed({
                    kind: "git",
                    repository: { rootPath: "/repo" },
                  } as VcsDriverRegistry.VcsDriverHandle),
              }),
            ),
            Layer.provide(Layer.mock(GitManager.GitManager)({})),
            Layer.provide(
              Layer.mock(GitVcsDriver.GitVcsDriver)({
                switchRef: () => Effect.die("switchRef must not run when checkout is busy"),
              }),
            ),
          ),
          Layer.mock(ProjectService.ProjectService)({
            snapshot: Effect.succeed({
              projects: [{ id: ProjectId.make("p1"), workspaceRoot: "/repo" }],
            } as never),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getShellSnapshot: () =>
              Effect.succeed({
                threads: [
                  {
                    id: ThreadId.make("t1"),
                    title: "busy thread",
                    projectId: ProjectId.make("p1"),
                    worktreePath: null,
                    activityRunStatus: "running",
                  },
                ],
                archivedThreads: [],
              } as never),
          }),
        ),
      ),
    ),
  );
});
