// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { resolveLockedWorkspaceCwd, runWorkspaceCommand } from "./execProcess.ts";

function stopGrandchild(pid: number) {
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

describe("workspace commands", () => {
  it.effect("resolves subdirectories and rejects files and junctions outside the workspace", () =>
    Effect.gen(function* () {
      const base = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "coop-exec-"))),
        (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const root = NodePath.join(base, "root");
      const sub = NodePath.join(root, "sub");
      const outside = NodePath.join(base, "root-other");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(sub, { recursive: true });
        await NodeFSP.mkdir(outside);
        await NodeFSP.writeFile(NodePath.join(root, "file"), "");
        await NodeFSP.symlink(outside, NodePath.join(root, "outside"), "junction");
      });
      const expected = yield* Effect.promise(() => NodeFSP.realpath(sub));
      assert.equal(
        yield* resolveLockedWorkspaceCwd(NodePath.toNamespacedPath(root), "sub"),
        expected,
      );
      for (const name of ["file", "outside", "../root-other"]) {
        const error = yield* resolveLockedWorkspaceCwd(root, name).pipe(Effect.flip);
        assert.equal(error.code, "invalid_request");
      }
    }),
  );

  it.live("settles after timeout even when a detached grandchild keeps both pipes open", () =>
    Effect.gen(function* () {
      const script =
        "const {spawn}=require('node:child_process');" +
        "const child=spawn(process.execPath,['-e','setTimeout(()=>console.log(987654321),6000)']," +
        "{detached:true,windowsHide:true,stdio:['ignore','inherit','inherit']});" +
        "console.log('holding:'+child.pid);child.unref()";
      const result = yield* runWorkspaceCommand({
        command: `node -e "${script}"`,
        cwd: process.cwd(),
        timeoutMs: 500,
      }).pipe(Effect.timeout("4 seconds"));
      const pid = Number(/holding:(\d+)/.exec(result.rawOutput)?.[1]);
      try {
        assert.isTrue(Number.isInteger(pid) && pid > 0, result.rawOutput);
        assert.isTrue(result.timedOut);
        assert.equal(result.exitCode, 124);
        assert.notInclude(result.rawOutput, "987654321");
      } finally {
        stopGrandchild(pid);
      }
    }),
  );
});
