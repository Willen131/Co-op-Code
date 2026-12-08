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
  return cleaned === trimmed ? cleaned : `${cleaned}-${digest}`;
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

export function resolveReadOnlyEmptyWorkspacePath(input: {
  readonly stateDir: string;
  readonly threadId: string;
}): string {
  const trimmedStateDir = input.stateDir.trim();
  if (trimmedStateDir.length === 0) {
    throw new Error("stateDir must be a non-empty path");
  }
  const baseRoot = NodePath.resolve(trimmedStateDir, EMPTY_WORKSPACES_DIRNAME);
  const safeSegment = toSafeWorkspaceSegment(input.threadId);
  const workspacePath = NodePath.resolve(baseRoot, safeSegment);
  assertSafeWorkspacePath(workspacePath, baseRoot);
  return workspacePath;
}

export function ensureReadOnlyEmptyWorkspaceSync(input: {
  readonly stateDir: string;
  readonly threadId: string;
}): string {
  const workspacePath = resolveReadOnlyEmptyWorkspacePath(input);
  const baseRoot = NodePath.resolve(input.stateDir.trim(), EMPTY_WORKSPACES_DIRNAME);
  NodeFS.mkdirSync(workspacePath, { recursive: true });
  assertSafeWorkspacePath(workspacePath, baseRoot);
  return workspacePath;
}

export const ensureReadOnlyEmptyWorkspace = Effect.fn("ReadOnlySandboxWorkspace.ensure")(
  function* (input: { readonly stateDir: string; readonly threadId: string }) {
    return yield* Effect.sync(() => ensureReadOnlyEmptyWorkspaceSync(input));
  },
);

export const cleanupReadOnlyEmptyWorkspace = Effect.fn("ReadOnlySandboxWorkspace.cleanup")(
  function* (input: { readonly stateDir: string; readonly threadId: string }) {
    const workspacePath = resolveReadOnlyEmptyWorkspacePath(input);
    yield* Effect.sync(() => {
      NodeFS.rmSync(workspacePath, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 50,
      });
    });
  },
);
