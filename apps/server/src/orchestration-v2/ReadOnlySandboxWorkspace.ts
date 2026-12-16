// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import { withWorkspaceLease } from "../workspace/workspaceLease.ts";

const EMPTY_WORKSPACES_DIRNAME = "empty-workspaces";
const MAX_SEGMENT_CHARS = 80;
const WINDOWS_RESERVED_SEGMENT_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function toSafeWorkspaceSegment(threadId: string): string {
  const trimmed = threadId.trim();
  const cleaned = trimmed
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, MAX_SEGMENT_CHARS)
    .replace(/[-_]+$/g, "");
  const digest = NodeCrypto.createHash("sha256")
    .update(trimmed.length > 0 ? trimmed : "empty")
    .digest("hex")
    .slice(0, 12);
  if (
    cleaned.length === 0 ||
    cleaned === "." ||
    cleaned === ".." ||
    WINDOWS_RESERVED_SEGMENT_PATTERN.test(cleaned)
  ) {
    return `thread-${digest}`;
  }
  // Always suffixed: case-insensitive filesystems fold `ThreadA` and `threada` into one directory.
  return `${cleaned}-${digest}`;
}

async function lstatOrUndefined(target: string) {
  try {
    return await NodeFSP.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

/** Removes a file, link, or junction without following it; Windows junctions need rmdir. */
async function removeEntryWithoutFollowing(target: string) {
  try {
    await NodeFSP.unlink(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    if (code !== "EPERM" && code !== "EISDIR") throw error;
    await NodeFSP.rmdir(target);
  }
}

/** A link or junction at the workspace or base root would let rm/mkdir reach outside stateDir. */
async function assertRealBase(baseRoot: string) {
  const baseStat = await lstatOrUndefined(baseRoot);
  if (baseStat && (baseStat.isSymbolicLink() || !baseStat.isDirectory())) {
    throw new Error(`Unsafe read-only workspace root: ${baseRoot}`);
  }
  return baseStat !== undefined;
}

async function assertNoLinkEscape(workspacePath: string, baseRoot: string) {
  if (!(await assertRealBase(baseRoot)) || (await NodeFSP.lstat(workspacePath)).isSymbolicLink()) {
    throw new Error(`Unsafe read-only empty workspace link: ${workspacePath}`);
  }
  const [workspace, base, home] = await Promise.all([
    NodeFSP.realpath(workspacePath),
    NodeFSP.realpath(baseRoot),
    NodeFSP.realpath(NodeOS.homedir()).catch(() => NodeOS.homedir()),
  ]);
  assertSafeWorkspacePath(workspace, base, home);
}

function samePath(left: string, right: string) {
  return (
    NodePath.relative(NodePath.toNamespacedPath(left), NodePath.toNamespacedPath(right)) === ""
  );
}

function assertSafeWorkspacePath(workspacePath: string, baseRoot: string, home: string): void {
  if (
    samePath(workspacePath, baseRoot) ||
    !samePath(NodePath.dirname(workspacePath), baseRoot) ||
    samePath(NodePath.parse(workspacePath).root, workspacePath) ||
    samePath(workspacePath, home)
  ) {
    throw new Error(`Unsafe read-only empty workspace path: ${workspacePath}`);
  }
}

function workspaceLocation(input: { readonly stateDir: string; readonly threadId: string }) {
  const trimmedStateDir = input.stateDir.trim();
  if (trimmedStateDir.length === 0) {
    throw new Error("stateDir must be a non-empty path");
  }
  const baseRoot = NodePath.resolve(trimmedStateDir, EMPTY_WORKSPACES_DIRNAME);
  const workspacePath = NodePath.resolve(baseRoot, toSafeWorkspaceSegment(input.threadId));
  assertSafeWorkspacePath(workspacePath, baseRoot, NodeOS.homedir());
  return { baseRoot, workspacePath };
}

export function resolveReadOnlyEmptyWorkspacePath(input: {
  readonly stateDir: string;
  readonly threadId: string;
}): string {
  return workspaceLocation(input).workspacePath;
}

// Keep the lease until uncancellable filesystem operations actually finish.
const withWorkspaceMutation = Effect.fn("ReadOnlySandboxWorkspace.mutate")(function <A>(
  workspacePath: string,
  mutate: () => Promise<A>,
) {
  const key = NodePath.toNamespacedPath(workspacePath);
  return withWorkspaceLease(
    NodePath.sep === "\\" ? key.toLowerCase() : key,
    Effect.uninterruptible(Effect.promise(mutate)),
  );
});

export const ensureReadOnlyEmptyWorkspace = Effect.fn("ReadOnlySandboxWorkspace.ensure")(
  function* (input: { readonly stateDir: string; readonly threadId: string }) {
    const { baseRoot, workspacePath } = workspaceLocation(input);
    return yield* withWorkspaceMutation(workspacePath, async () => {
      await NodeFSP.mkdir(baseRoot, { recursive: true });
      if (!(await assertRealBase(baseRoot))) {
        throw new Error(`Missing read-only workspace root: ${baseRoot}`);
      }
      const existing = await lstatOrUndefined(workspacePath);
      if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) {
        await removeEntryWithoutFollowing(workspacePath);
      }
      await NodeFSP.mkdir(workspacePath, { recursive: true });
      await assertNoLinkEscape(workspacePath, baseRoot);
      return workspacePath;
    });
  },
);

export const cleanupReadOnlyEmptyWorkspace = Effect.fn("ReadOnlySandboxWorkspace.cleanup")(
  function* (input: { readonly stateDir: string; readonly threadId: string }) {
    const { baseRoot, workspacePath } = workspaceLocation(input);
    yield* withWorkspaceMutation(workspacePath, async () => {
      if (!(await assertRealBase(baseRoot))) return;
      const existing = await lstatOrUndefined(workspacePath);
      if (existing === undefined) return;
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        await removeEntryWithoutFollowing(workspacePath);
        return;
      }
      await assertNoLinkEscape(workspacePath, baseRoot);
      await NodeFSP.rm(workspacePath, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 50,
      });
    });
  },
);
