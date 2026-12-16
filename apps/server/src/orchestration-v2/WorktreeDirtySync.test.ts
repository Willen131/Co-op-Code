// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  captureWorkspaceBaselineSnapshot,
  computeNetWorkspaceChanges,
  makeBaselineSnapshotCache,
  syncParentDirtyWorktreeToChild,
} from "./WorktreeDirtySync.ts";

const status = "# branch.oid abc123\0# branch.head main\0";

describe("WorktreeDirtySync", () => {
  it.effect("shares one git status across six captures and refreshes after 1500 ms", () =>
    Effect.gen(function* () {
      let runs = 0;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const capture = makeBaselineSnapshotCache({
        runGit: () =>
          Effect.gen(function* () {
            runs++;
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            return status;
          }),
      });
      const group = yield* Effect.all(
        Array.from({ length: 6 }, (_, i) => capture(i % 2 ? "." : "./nested/..")),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Deferred.succeed(release, undefined);
      const snapshots = yield* Fiber.join(group);
      assert.isTrue(snapshots.every((item) => item === snapshots[0]));
      assert.equal(snapshots[0]?.headCommit, "abc123");
      yield* TestClock.adjust(1499);
      yield* capture(".");
      assert.equal(runs, 1);
      yield* TestClock.adjust(2);
      yield* capture(".");
      assert.equal(runs, 2);
    }),
  );

  it.effect("releases waiters and never caches failed, interrupted or oversized samples", () =>
    Effect.gen(function* () {
      for (const reason of ["timeout", "interrupt", "defect", "overflow"] as const) {
        let runs = 0;
        const started = yield* Deferred.make<void>();
        const capture = makeBaselineSnapshotCache({
          runGit: () =>
            Effect.gen(function* () {
              if (++runs > 1) return status;
              yield* Deferred.succeed(started, undefined);
              if (reason === "defect") return yield* Effect.die("unavailable");
              if (reason === "overflow") return status + "x".repeat(16 * 1024 * 1024);
              return yield* Effect.never;
            }),
        });
        const first = yield* capture(".").pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const waiter =
          reason === "interrupt" || reason === "timeout"
            ? yield* capture(".").pipe(Effect.forkChild({ startImmediately: true }))
            : undefined;
        if (reason === "interrupt") {
          yield* Fiber.interrupt(first);
        } else {
          if (reason === "timeout") yield* TestClock.adjust("10 seconds");
          assert.equal((yield* Fiber.join(first)).headCommit, null);
        }
        if (waiter) assert.equal((yield* Fiber.join(waiter)).headCommit, null);
        assert.equal((yield* capture(".")).headCommit, "abc123");
        assert.equal(runs, 2);
      }
    }),
  );

  it.effect("copies renamed paths with spaces without crossing directory links", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "coop-sync-links-"))),
        (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const parent = NodePath.join(root, "parent");
      const child = NodePath.join(root, "child");
      const outside = NodePath.join(root, "child-other");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(parent);
        await NodeFSP.mkdir(child);
        await NodeFSP.mkdir(outside);
        await NodeFSP.writeFile(NodePath.join(outside, "file.ts"), "unchanged");
        await NodeFSP.writeFile(NodePath.join(child, "old name.ts"), "before");
        await NodeFSP.writeFile(NodePath.join(parent, "new name.ts"), "after");
        await NodeFSP.mkdir(NodePath.join(parent, "dst"));
        await NodeFSP.writeFile(NodePath.join(parent, "dst/file.ts"), "overwrite");
        await NodeFSP.symlink(outside, NodePath.join(child, "dst"), "junction");
        await NodeFSP.symlink(outside, NodePath.join(parent, "src"), "junction");
      });
      const raw =
        status +
        "2 R. N... 100644 100644 100644 a b R100 new name.ts\0old name.ts\0" +
        "? dst/file.ts\0? src/file.ts\0";
      const result = yield* syncParentDirtyWorktreeToChild({
        parentCwd: parent,
        childWorktreePath: child,
        runGit: (cwd) => Effect.succeed(NodePath.basename(cwd) === "parent" ? raw : status),
      });
      assert.deepEqual(result.deletedFiles, ["old name.ts"]);
      assert.deepEqual(result.syncedFiles, ["new name.ts"]);
      assert.deepEqual(result.skippedUnsafeFiles, ["dst/file.ts", "src/file.ts"]);
      const read = (path: string) => NodeFSP.readFile(path, "utf8");
      assert.equal(
        yield* Effect.promise(() => read(NodePath.join(outside, "file.ts"))),
        "unchanged",
      );
      assert.equal(yield* Effect.promise(() => read(NodePath.join(child, "new name.ts"))), "after");
    }),
  );

  it.effect("only reads small files and detects size and mtime changes above 2 MiB", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "coop-fingerprint-"))),
        (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const big = NodePath.join(root, "large.bin");
      const small = NodePath.join(root, "small.ts");
      yield* Effect.promise(() => NodeFSP.writeFile(big, Buffer.alloc(2 * 1024 * 1024 + 1)));
      yield* Effect.promise(() => NodeFSP.writeFile(small, "export const ok = true;"));
      const stat = yield* Effect.promise(() => NodeFSP.stat(big));
      const options = { runGit: () => Effect.succeed(status + "? large.bin\0? small.ts\0") };
      using read = vi.spyOn(NodeFS.promises, "readFile");
      const baseline = yield* captureWorkspaceBaselineSnapshot(root, options);
      assert.equal(
        baseline.files.get("large.bin")?.sha256,
        `stat:${stat.size}:${Math.trunc(stat.mtimeMs)}`,
      );
      assert.match(baseline.files.get("small.ts")?.sha256 ?? "", /^[a-f0-9]{64}$/);
      yield* Effect.promise(() => NodeFSP.utimes(big, 10000, 10000));
      const touched = yield* computeNetWorkspaceChanges(baseline, root, options);
      assert.deepEqual(touched.modified, ["large.bin"]);
      const updated = yield* captureWorkspaceBaselineSnapshot(root, options);
      yield* Effect.promise(() => NodeFSP.appendFile(big, "x"));
      yield* Effect.promise(() => NodeFSP.utimes(big, 10000, 10000));
      assert.deepEqual((yield* computeNetWorkspaceChanges(updated, root, options)).modified, [
        "large.bin",
      ]);
      assert.isTrue(read.mock.calls.some(([file]) => file === small));
      assert.isFalse(read.mock.calls.some(([file]) => file === big));
    }),
  );
});
