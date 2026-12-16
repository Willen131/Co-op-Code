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
  resolveReadOnlyEmptyWorkspacePath,
} from "./ReadOnlySandboxWorkspace.ts";

describe("ReadOnlySandboxWorkspace", () => {
  it.effect(
    "anchors workspaces inside stateDir/empty-workspaces and sanitizes traversal inputs",
    () =>
      Effect.sync(() => {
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
      }),
  );

  it.effect("keeps thread ids that differ only by case in distinct directories", () =>
    Effect.sync(() => {
      const tempStateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-ro-ws-case-"));
      try {
        const upper = resolveReadOnlyEmptyWorkspacePath({
          stateDir: tempStateDir,
          threadId: "ThreadA",
        });
        const lower = resolveReadOnlyEmptyWorkspacePath({
          stateDir: tempStateDir,
          threadId: "threada",
        });
        assert.notEqual(upper.toLowerCase(), lower.toLowerCase());
      } finally {
        NodeFS.rmSync(tempStateDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("replaces stale files and links without touching their targets", () =>
    Effect.gen(function* () {
      const tempStateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-ro-ws-link-"));
      const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-ro-ws-outside-"));
      try {
        const input = { stateDir: tempStateDir, threadId: "thread-stale" };
        const workspace = resolveReadOnlyEmptyWorkspacePath(input);
        NodeFS.mkdirSync(NodePath.dirname(workspace), { recursive: true });
        NodeFS.writeFileSync(workspace, "stale");
        assert.isTrue(NodeFS.statSync(yield* ensureReadOnlyEmptyWorkspace(input)).isDirectory());

        const linkedInput = { stateDir: tempStateDir, threadId: "thread-linked" };
        const linked = resolveReadOnlyEmptyWorkspacePath(linkedInput);
        NodeFS.writeFileSync(NodePath.join(outside, "keep.txt"), "keep");
        NodeFS.symlinkSync(outside, linked, "junction");
        // The link is replaced by a real directory; its target is never touched.
        const ensured = yield* ensureReadOnlyEmptyWorkspace(linkedInput);
        assert.isFalse(NodeFS.lstatSync(ensured).isSymbolicLink());
        assert.isTrue(NodeFS.existsSync(NodePath.join(outside, "keep.txt")));
      } finally {
        NodeFS.rmSync(tempStateDir, { recursive: true, force: true });
        NodeFS.rmSync(outside, { recursive: true, force: true });
      }
    }),
  );

  it.effect("rejects a linked base before removing any stale file through it", () =>
    Effect.gen(function* () {
      const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-ro-base-"));
      try {
        const input = { stateDir, threadId: "linked-base" };
        const workspace = resolveReadOnlyEmptyWorkspacePath(input);
        const outside = NodePath.join(stateDir, "outside");
        const sentinel = NodePath.join(outside, NodePath.basename(workspace));
        NodeFS.mkdirSync(outside);
        NodeFS.symlinkSync(outside, NodePath.dirname(workspace), "junction");
        NodeFS.writeFileSync(sentinel, "keep");
        for (const operation of [
          ensureReadOnlyEmptyWorkspace(input),
          cleanupReadOnlyEmptyWorkspace(input),
        ]) {
          const result = yield* Effect.exit(operation);
          assert.equal(result._tag, "Failure");
          assert.equal(NodeFS.readFileSync(sentinel, "utf8"), "keep");
        }
      } finally {
        NodeFS.rmSync(stateDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("cleanup unlinks a linked workspace without deleting its target", () =>
    Effect.gen(function* () {
      const tempStateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-ro-ws-rm-"));
      const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-ro-ws-rmout-"));
      try {
        const input = { stateDir: tempStateDir, threadId: "thread-rm" };
        const linked = resolveReadOnlyEmptyWorkspacePath(input);
        NodeFS.mkdirSync(NodePath.dirname(linked), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(outside, "keep.txt"), "keep");
        NodeFS.symlinkSync(outside, linked, "junction");
        yield* cleanupReadOnlyEmptyWorkspace(input);
        assert.isFalse(NodeFS.existsSync(linked));
        assert.isTrue(NodeFS.existsSync(NodePath.join(outside, "keep.txt")));
      } finally {
        NodeFS.rmSync(tempStateDir, { recursive: true, force: true });
        NodeFS.rmSync(outside, { recursive: true, force: true });
      }
    }),
  );

  it.effect("supports concurrent creation and cleanup of the same workspace", () =>
    Effect.gen(function* () {
      const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-ro-concurrent-"));
      try {
        const input = { stateDir, threadId: "thread-1" };
        const ensure = ensureReadOnlyEmptyWorkspace(input);
        const cleanup = cleanupReadOnlyEmptyWorkspace(input);
        const [first, second] = yield* Effect.all([ensure, ensure], { concurrency: "unbounded" });
        assert.equal(first, second);
        assert.deepEqual(NodeFS.readdirSync(first), []);
        yield* Effect.all([cleanup, ensure, cleanup], { concurrency: "unbounded" });
        yield* cleanup;
        assert.isFalse(NodeFS.existsSync(first));
      } finally {
        NodeFS.rmSync(stateDir, { recursive: true, force: true });
      }
    }),
  );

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
