// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { isPathInsideDir, normalizePathForGuard } from "./ReadOnlyGuard.ts";
import {
  cleanupReadOnlyEmptyWorkspace,
  ensureReadOnlyEmptyWorkspace,
  ensureReadOnlyEmptyWorkspaceSync,
  resolveReadOnlyEmptyWorkspacePath,
} from "./ReadOnlySandboxWorkspace.ts";

describe("ReadOnlySandboxWorkspace", () => {
  it("anchors workspace strictly inside stateDir/empty-workspaces and sanitizes traversal inputs", () => {
    const tempStateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-ro-ws-"));
    try {
      const baseRoot = NodePath.resolve(tempStateDir, "empty-workspaces");
      const normBaseRoot = normalizePathForGuard(baseRoot);
      const normHome = normalizePathForGuard(NodeOS.homedir());

      const traversalInputs = [
        "thread-normal-123",
        "../../etc/passwd",
        "..\\..\\Windows\\System32",
        "..",
        ".",
        "",
        "   ",
        "CON",
        "thread:nested/sub\\id",
      ];

      const resolvedPaths = new Set<string>();
      for (const threadId of traversalInputs) {
        const resolved = resolveReadOnlyEmptyWorkspacePath({
          stateDir: tempStateDir,
          threadId,
        });
        const normResolved = normalizePathForGuard(resolved);
        assert.isTrue(isPathInsideDir(resolved, baseRoot), `Outside baseRoot: ${resolved}`);
        assert.notEqual(normResolved, normBaseRoot);
        assert.notEqual(normResolved, normHome);
        assert.notEqual(normResolved, "/");
        assert.isFalse(/^[a-z]:\/?$/i.test(normResolved));
        assert.notEqual(NodePath.parse(resolved).root, resolved);
        assert.equal(NodePath.dirname(resolved), baseRoot);
        assert.isFalse(NodePath.basename(resolved).includes(".."));
        resolvedPaths.add(normResolved);
      }
      assert.isAtLeast(resolvedPaths.size, traversalInputs.length - 1);
      assert.throws(() =>
        resolveReadOnlyEmptyWorkspacePath({ stateDir: "   ", threadId: "thread-1" }),
      );
    } finally {
      NodeFS.rmSync(tempStateDir, { recursive: true, force: true });
    }
  });

  it("idempotently creates an empty directory synchronously", () => {
    const tempStateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-ro-ws-sync-"));
    try {
      const first = ensureReadOnlyEmptyWorkspaceSync({
        stateDir: tempStateDir,
        threadId: "thread:sync-1",
      });
      const second = ensureReadOnlyEmptyWorkspaceSync({
        stateDir: tempStateDir,
        threadId: "thread:sync-1",
      });
      assert.equal(first, second);
      assert.isTrue(NodeFS.statSync(first).isDirectory());
      assert.deepEqual(NodeFS.readdirSync(first), []);
    } finally {
      NodeFS.rmSync(tempStateDir, { recursive: true, force: true });
    }
  });

  it.effect("creates and cleans up empty workspaces via Effect helpers", () =>
    Effect.gen(function* () {
      const tempStateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-ro-ws-eff-"));
      try {
        const ensured = yield* ensureReadOnlyEmptyWorkspace({
          stateDir: tempStateDir,
          threadId: "../../etc",
        });
        assert.isTrue(NodeFS.existsSync(ensured));
        assert.deepEqual(NodeFS.readdirSync(ensured), []);

        yield* cleanupReadOnlyEmptyWorkspace({
          stateDir: tempStateDir,
          threadId: "../../etc",
        });
        assert.isFalse(NodeFS.existsSync(ensured));

        yield* cleanupReadOnlyEmptyWorkspace({
          stateDir: tempStateDir,
          threadId: "../../etc",
        });
      } finally {
        NodeFS.rmSync(tempStateDir, { recursive: true, force: true });
      }
    }),
  );
});
