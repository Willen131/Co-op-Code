// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { buildBriefingContext, extractExportedSignatures } from "./BriefingPackService.ts";
import { computeNetWorkspaceChanges, syncParentDirtyWorktreeToChild } from "./WorktreeDirtySync.ts";

function git(cwd: string, args: ReadonlyArray<string>): void {
  const res = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
}

describe("WorktreeDirtySync", () => {
  it.effect(
    "copies parent changes while respecting gitignore, the size cap and baseline isolation",
    () =>
      Effect.gen(function* () {
        const tempBase = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-dirty-sync-"));
        const parentDir = NodePath.join(tempBase, "parent");
        const childDir = NodePath.join(tempBase, "child");
        try {
          NodeFS.mkdirSync(parentDir, { recursive: true });
          git(parentDir, ["init", "-q"]);
          git(parentDir, ["config", "user.email", "test@coop.local"]);
          git(parentDir, ["config", "user.name", "Coop Test"]);
          NodeFS.writeFileSync(NodePath.join(parentDir, ".gitignore"), "ignored.log\n");
          NodeFS.writeFileSync(NodePath.join(parentDir, "keep.ts"), "export const v = 1;\n");
          NodeFS.writeFileSync(
            NodePath.join(parentDir, "remove-me.ts"),
            "export const gone = true;\n",
          );
          git(parentDir, ["add", "."]);
          git(parentDir, ["commit", "-q", "-m", "init"]);
          git(parentDir, ["worktree", "add", "-q", "-b", "child-branch", childDir, "HEAD"]);

          // Parent uncommitted dirty changes: modify, add untracked, delete, gitignored, oversized.
          NodeFS.writeFileSync(NodePath.join(parentDir, "keep.ts"), "export const v = 2;\n");
          NodeFS.writeFileSync(
            NodePath.join(parentDir, "new-file.ts"),
            "export const added = 1;\n",
          );
          NodeFS.rmSync(NodePath.join(parentDir, "remove-me.ts"));
          NodeFS.writeFileSync(NodePath.join(parentDir, "ignored.log"), "secret");
          NodeFS.writeFileSync(
            NodePath.join(parentDir, "big.bin"),
            Buffer.alloc(1024 * 1024 * 2 + 16),
          );

          const synced = yield* syncParentDirtyWorktreeToChild({
            parentCwd: parentDir,
            childWorktreePath: childDir,
          });
          assert.include(synced.syncedFiles, "keep.ts");
          assert.include(synced.syncedFiles, "new-file.ts");
          assert.include(synced.deletedFiles, "remove-me.ts");
          assert.include(synced.skippedLargeFiles, "big.bin");
          assert.equal(
            NodeFS.readFileSync(NodePath.join(childDir, "keep.ts"), "utf8"),
            "export const v = 2;\n",
          );
          assert.isFalse(NodeFS.existsSync(NodePath.join(childDir, "remove-me.ts")));
          assert.isFalse(NodeFS.existsSync(NodePath.join(childDir, "ignored.log")));
          assert.isFalse(NodeFS.existsSync(NodePath.join(childDir, "big.bin")));

          // Immediately after sync, child's net changes must be empty (parent dirt is excluded).
          const beforeChildEdits = yield* computeNetWorkspaceChanges(synced.baseline, childDir);
          assert.deepEqual(beforeChildEdits.allChanged, []);

          // After child makes its own edit, ONLY child's own file appears in net changes.
          NodeFS.writeFileSync(NodePath.join(childDir, "child-only.ts"), "export const c = 42;\n");
          const afterChildEdits = yield* computeNetWorkspaceChanges(synced.baseline, childDir);
          assert.deepEqual(afterChildEdits.added, ["child-only.ts"]);
          assert.deepEqual(afterChildEdits.allChanged, ["child-only.ts"]);
        } finally {
          NodeFS.rmSync(tempBase, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
      }),
  );
});

describe("BriefingPackService", () => {
  it.effect(
    "yields during file I/O, caps reads at 256 KiB and excludes linked external files",
    () =>
      Effect.gen(function* () {
        const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-briefing-bound-"));
        try {
          const workspaceRoot = NodePath.join(base, "root");
          const outside = NodePath.join(base, "root-other");
          NodeFS.mkdirSync(workspaceRoot);
          NodeFS.mkdirSync(outside);
          NodeFS.symlinkSync(outside, NodePath.join(workspaceRoot, "link"), "junction");
          NodeFS.writeFileSync(NodePath.join(outside, "secret.ts"), "export interface Secret {}");
          const prefix =
            'import type { Secret } from "./link/secret";\nexport interface Visible {}\n';
          NodeFS.writeFileSync(
            NodePath.join(workspaceRoot, "entry.ts"),
            prefix.padEnd(256 * 1024, " ") + "\nexport interface BeyondLimit {}",
          );
          const reading = yield* buildBriefingContext({
            workspaceRoot,
            focusFiles: ["entry.ts"],
          }).pipe(Effect.forkScoped({ startImmediately: true }));
          const synchronous = reading.pollUnsafe();
          const pack = yield* Fiber.join(reading);
          assert.isUndefined(synchronous);
          assert.equal(
            pack.text,
            "<briefing_context>\n### entry.ts\nexport interface Visible {}\n</briefing_context>",
          );
          assert.deepEqual(pack.oneHopFiles, []);
          const escaped = yield* buildBriefingContext({
            workspaceRoot,
            focusFiles: ["link/secret.ts"],
          }).pipe(Effect.flip);
          assert.equal(escaped.code, "invalid_request");
        } finally {
          NodeFS.rmSync(base, { recursive: true, force: true });
        }
      }),
  );
  it.effect("extracts exported signatures without bodies", () =>
    Effect.sync(() => {
      const sigs = extractExportedSignatures(`
export interface Foo { id: string }
export function runWork(x: number): string {
  const internal = x * 2;
  return String(internal);
}
export class Worker {
  async execute(id: string): Promise<void> {
    console.log(id);
  }
}
`);
      assert.isTrue(sigs.some((s) => s.includes("export interface Foo")));
      assert.isTrue(sigs.some((s) => s.includes("export function runWork(x: number): string")));
      assert.isTrue(sigs.some((s) => s.includes("async execute(id: string): Promise<void>")));
      assert.isFalse(sigs.some((s) => s.includes("console.log")));
    }),
  );

  it.effect(
    "builds bounded <briefing_context>, includes allowedPaths, and blocks path escapes",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-briefing-"));
        try {
          NodeFS.mkdirSync(NodePath.join(tempDir, "src"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(tempDir, "src", "types.ts"),
            "export interface TaskContract { readonly id: string }\n",
          );
          NodeFS.writeFileSync(
            NodePath.join(tempDir, "src", "entry.ts"),
            `import type { TaskContract } from "./types.ts";\nexport function start(c: TaskContract): void { /* huge body */ }\n`,
          );
          const pack = yield* buildBriefingContext({
            workspaceRoot: tempDir,
            focusFiles: ["src/entry.ts"],
            allowedPaths: ["src/entry.ts"],
            maxChars: 2_500,
          });
          assert.include(pack.text, "<briefing_context>");
          assert.include(pack.text, "Allowed edit paths");
          assert.include(pack.text, "export function start(c: TaskContract): void");
          assert.include(pack.text, "export interface TaskContract");
          assert.isAtMost(pack.text.length, 2_500);

          const escaped = yield* buildBriefingContext({
            workspaceRoot: tempDir,
            focusFiles: ["../escape.ts"],
          }).pipe(Effect.flip);
          assert.equal(escaped.code, "invalid_request");
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );
});
