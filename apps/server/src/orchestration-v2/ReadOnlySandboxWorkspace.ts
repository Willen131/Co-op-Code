// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import { isPathInsideDir, normalizePathForGuard } from "./ReadOnlyGuard.ts";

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

const realpathNative = (target: string) =>
  (NodeFS.realpathSync.native ?? NodeFS.realpathSync)(target);

function lstatOrUndefined(target: string): NodeFS.Stats | undefined {
  try {
    return NodeFS.lstatSync(target);
  } catch {
    return undefined;
  }
}

/** Removes a file, link, or junction without following it; Windows junctions need rmdir. */
function removeEntryWithoutFollowing(target: string): void {
  try {
    NodeFS.unlinkSync(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    if (code !== "EPERM" && code !== "EISDIR") throw error;
    NodeFS.rmdirSync(target);
  }
}

/** A link or junction at the workspace or base root would let rm/mkdir reach outside stateDir. */
function assertNoLinkEscape(workspacePath: string, baseRoot: string): void {
  const baseStat = lstatOrUndefined(baseRoot);
  if (baseStat === undefined) return;
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw new Error(`Unsafe read-only workspace root: ${baseRoot}`);
  }
  const workspaceStat = lstatOrUndefined(workspacePath);
  if (workspaceStat === undefined) return;
  if (workspaceStat.isSymbolicLink()) {
    throw new Error(`Unsafe read-only empty workspace link: ${workspacePath}`);
  }
  if (!isPathInsideDir(realpathNative(workspacePath), realpathNative(baseRoot))) {
    throw new Error(`Unsafe read-only empty workspace path: ${workspacePath}`);
  }
}

function isFilesystemRoot(candidate: string, normalized: string): boolean {
  return (
    normalized === "/" ||
    /^[a-z]:\/?$/i.test(normalized) ||
    NodePath.parse(candidate).root === candidate
  );
}

function assertSafeWorkspacePath(workspacePath: string, baseRoot: string): void {
  const normWorkspace = normalizePathForGuard(workspacePath);
  const normBaseRoot = normalizePathForGuard(baseRoot);
  const normHome = normalizePathForGuard(NodeOS.homedir());
  if (
    normWorkspace.length === 0 ||
    normBaseRoot.length === 0 ||
    normWorkspace === normBaseRoot ||
    !isPathInsideDir(normWorkspace, normBaseRoot) ||
    isFilesystemRoot(workspacePath, normWorkspace) ||
    (normHome.length > 0 && normWorkspace === normHome)
  ) {
    throw new Error(`Unsafe read-only empty workspace path: ${workspacePath}`);
  }
}

/** Lexical location only: the guard below follows links, which must not run before a stale link is removed. */
function workspaceLocation(input: { readonly stateDir: string; readonly threadId: string }) {
  const trimmedStateDir = input.stateDir.trim();
  if (trimmedStateDir.length === 0) {
    throw new Error("stateDir must be a non-empty path");
  }
  const baseRoot = NodePath.resolve(trimmedStateDir, EMPTY_WORKSPACES_DIRNAME);
  const workspacePath = NodePath.resolve(baseRoot, toSafeWorkspaceSegment(input.threadId));
  if (NodePath.dirname(workspacePath) !== baseRoot) {
    throw new Error(`Unsafe read-only empty workspace path: ${workspacePath}`);
  }
  return { baseRoot, workspacePath };
}

export function resolveReadOnlyEmptyWorkspacePath(input: {
  readonly stateDir: string;
  readonly threadId: string;
}): string {
  const { baseRoot, workspacePath } = workspaceLocation(input);
  assertSafeWorkspacePath(workspacePath, baseRoot);
  return workspacePath;
}

export function ensureReadOnlyEmptyWorkspaceSync(input: {
  readonly stateDir: string;
  readonly threadId: string;
}): string {
  const { baseRoot, workspacePath } = workspaceLocation(input);
  NodeFS.mkdirSync(baseRoot, { recursive: true });
  const existing = lstatOrUndefined(workspacePath);
  // A stale file or link with the workspace's name is replaced, never followed.
  if (existing !== undefined && (existing.isSymbolicLink() || !existing.isDirectory())) {
    removeEntryWithoutFollowing(workspacePath);
  }
  assertNoLinkEscape(workspacePath, baseRoot);
  NodeFS.mkdirSync(workspacePath, { recursive: true });
  assertSafeWorkspacePath(workspacePath, baseRoot);
  assertNoLinkEscape(workspacePath, baseRoot);
  return workspacePath;
}

export const ensureReadOnlyEmptyWorkspace = Effect.fn("ReadOnlySandboxWorkspace.ensure")(
  function* (input: { readonly stateDir: string; readonly threadId: string }) {
    return yield* Effect.sync(() => ensureReadOnlyEmptyWorkspaceSync(input));
  },
);

export const cleanupReadOnlyEmptyWorkspace = Effect.fn("ReadOnlySandboxWorkspace.cleanup")(
  function* (input: { readonly stateDir: string; readonly threadId: string }) {
    const { baseRoot, workspacePath } = workspaceLocation(input);
    yield* Effect.sync(() => {
      const existing = lstatOrUndefined(workspacePath);
      if (existing === undefined) return;
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        removeEntryWithoutFollowing(workspacePath);
        return;
      }
      assertNoLinkEscape(workspacePath, baseRoot);
      assertSafeWorkspacePath(workspacePath, baseRoot);
      NodeFS.rmSync(workspacePath, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 50,
      });
    });
  },
);
