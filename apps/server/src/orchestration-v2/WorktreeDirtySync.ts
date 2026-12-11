// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ThreadId } from "@coop-code/contracts";

import { isPathInsideDir } from "./ReadOnlyGuard.ts";

const DEFAULT_DIRTY_SYNC_MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_REGISTRY_ENTRIES = 512;

export interface WorkspaceBaselineFileEntry {
  readonly status: string;
  /** SHA-256 hex of file bytes at baseline, or null if deleted/missing. */
  readonly sha256: string | null;
}

export interface WorkspaceBaselineSnapshot {
  readonly cwd: string;
  readonly headCommit: string | null;
  readonly files: ReadonlyMap<string, WorkspaceBaselineFileEntry>;
}

export interface DirtyWorktreeSyncResult {
  readonly syncedFiles: ReadonlyArray<string>;
  readonly deletedFiles: ReadonlyArray<string>;
  readonly skippedLargeFiles: ReadonlyArray<string>;
  readonly skippedUnsafeFiles: ReadonlyArray<string>;
  readonly baseline: WorkspaceBaselineSnapshot;
}

export interface NetWorkspaceChanges {
  readonly added: ReadonlyArray<string>;
  readonly modified: ReadonlyArray<string>;
  readonly deleted: ReadonlyArray<string>;
  readonly allChanged: ReadonlyArray<string>;
  readonly insertions: number;
  readonly deletions: number;
}

function runGitSync(cwd: string, args: ReadonlyArray<string>): string | null {
  const res = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return res.status === 0 ? res.stdout : null;
}

function toPosixRelative(rawPath: string): string | null {
  const normalized = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (
    normalized.length === 0 ||
    normalized.startsWith("/") ||
    /^[a-z]:/i.test(normalized) ||
    normalized.split("/").some((seg) => seg === ".." || seg === ".git")
  ) {
    return null;
  }
  return normalized;
}

function hashFileOrNull(absPath: string): string | null {
  try {
    const stat = NodeFS.lstatSync(absPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    return NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(absPath)).digest("hex");
  } catch {
    return null;
  }
}

interface PorcelainEntry {
  readonly relPath: string;
  readonly status: string;
  readonly deleted: boolean;
}

function readPorcelainEntries(cwd: string): ReadonlyArray<PorcelainEntry> {
  const raw = runGitSync(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (raw === null || raw.length === 0) return [];
  const tokens = raw.split("\0");
  const entries: Array<PorcelainEntry> = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.length < 4) continue;
    const status = token.slice(0, 2);
    const firstPath = token.slice(3);
    // For renames/copies in -z output, the next NUL token is the original path.
    if (status.includes("R") || status.includes("C")) {
      const origPath = tokens[i + 1];
      i += 1;
      const origRel = origPath ? toPosixRelative(origPath) : null;
      if (origRel && status.includes("R")) {
        entries.push({ relPath: origRel, status: "D ", deleted: true });
      }
    }
    const relPath = toPosixRelative(firstPath);
    if (!relPath) continue;
    const deleted = status[0] === "D" || status[1] === "D";
    entries.push({ relPath, status, deleted });
  }
  return entries;
}

export function captureWorkspaceBaselineSnapshot(cwd: string): WorkspaceBaselineSnapshot {
  const resolvedCwd = NodePath.resolve(cwd);
  const headRaw = runGitSync(resolvedCwd, ["rev-parse", "HEAD"]);
  const headCommit = headRaw ? headRaw.trim() || null : null;
  const files = new Map<string, WorkspaceBaselineFileEntry>();
  for (const entry of readPorcelainEntries(resolvedCwd)) {
    const abs = NodePath.resolve(resolvedCwd, entry.relPath);
    files.set(entry.relPath, {
      status: entry.status,
      sha256: entry.deleted ? null : hashFileOrNull(abs),
    });
  }
  return { cwd: resolvedCwd, headCommit, files };
}

export function syncParentDirtyWorktreeToChild(input: {
  readonly parentCwd: string;
  readonly childWorktreePath: string;
  readonly maxFileBytes?: number | undefined;
}): DirtyWorktreeSyncResult {
  const realpath = NodeFS.realpathSync.native ?? NodeFS.realpathSync;
  const parentRoot = realpath(NodePath.resolve(input.parentCwd));
  const childRoot = realpath(NodePath.resolve(input.childWorktreePath));
  const maxBytes = input.maxFileBytes ?? DEFAULT_DIRTY_SYNC_MAX_FILE_BYTES;
  const entries = readPorcelainEntries(parentRoot);

  const syncedFiles: Array<string> = [];
  const deletedFiles: Array<string> = [];
  const skippedLargeFiles: Array<string> = [];
  const skippedUnsafeFiles: Array<string> = [];

  for (const entry of entries) {
    const srcPath = NodePath.resolve(parentRoot, entry.relPath);
    const dstPath = NodePath.resolve(childRoot, entry.relPath);
    if (!isPathInsideDir(srcPath, parentRoot) || !isPathInsideDir(dstPath, childRoot)) {
      skippedUnsafeFiles.push(entry.relPath);
      continue;
    }
    if (entry.deleted) {
      try {
        const dstStat = NodeFS.lstatSync(dstPath);
        if (!dstStat.isSymbolicLink() && dstStat.isFile()) {
          NodeFS.rmSync(dstPath, { force: true });
          deletedFiles.push(entry.relPath);
        }
      } catch {
        // Already absent in child.
      }
      continue;
    }
    let srcStat: NodeFS.Stats;
    try {
      srcStat = NodeFS.lstatSync(srcPath);
    } catch {
      continue;
    }
    if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
      skippedUnsafeFiles.push(entry.relPath);
      continue;
    }
    if (!isPathInsideDir(realpath(srcPath), parentRoot)) {
      skippedUnsafeFiles.push(entry.relPath);
      continue;
    }
    if (srcStat.size > maxBytes) {
      skippedLargeFiles.push(entry.relPath);
      continue;
    }
    NodeFS.mkdirSync(NodePath.dirname(dstPath), { recursive: true });
    NodeFS.copyFileSync(srcPath, dstPath);
    syncedFiles.push(entry.relPath);
  }

  const baseline = captureWorkspaceBaselineSnapshot(childRoot);
  return { syncedFiles, deletedFiles, skippedLargeFiles, skippedUnsafeFiles, baseline };
}

function parseNumstatTotals(cwd: string, files: ReadonlySet<string>, baseCommit: string | null) {
  if (files.size === 0) return { insertions: 0, deletions: 0 };
  const raw = runGitSync(
    cwd,
    baseCommit ? ["diff", "--numstat", baseCommit] : ["diff", "--numstat"],
  );
  let insertions = 0;
  let deletions = 0;
  if (raw) {
    for (const line of raw.split(/\r?\n/)) {
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const rel = toPosixRelative(parts[2]!);
      if (!rel || !files.has(rel)) continue;
      const ins = Number.parseInt(parts[0]!, 10);
      const del = Number.parseInt(parts[1]!, 10);
      if (Number.isFinite(ins)) insertions += ins;
      if (Number.isFinite(del)) deletions += del;
    }
  }
  return { insertions, deletions };
}

export function computeNetWorkspaceChanges(
  baseline: WorkspaceBaselineSnapshot,
  currentCwd = baseline.cwd,
): NetWorkspaceChanges {
  const resolved = NodePath.resolve(currentCwd);
  const current = captureWorkspaceBaselineSnapshot(resolved);
  const committedFiles = new Set<string>();
  if (baseline.headCommit && current.headCommit && baseline.headCommit !== current.headCommit) {
    const raw = runGitSync(resolved, ["diff", "--name-only", baseline.headCommit, "HEAD"]);
    if (raw) {
      for (const line of raw.split(/\r?\n/)) {
        const rel = toPosixRelative(line.trim());
        if (rel) committedFiles.add(rel);
      }
    }
  }

  const added: Array<string> = [];
  const modified: Array<string> = [];
  const deleted: Array<string> = [];
  const allPaths = new Set<string>([
    ...baseline.files.keys(),
    ...current.files.keys(),
    ...committedFiles,
  ]);

  for (const rel of [...allPaths].toSorted()) {
    const baseEntry = baseline.files.get(rel);
    const curEntry = current.files.get(rel);
    if (curEntry && baseEntry && curEntry.sha256 === baseEntry.sha256 && !committedFiles.has(rel)) {
      continue;
    }
    if (curEntry && curEntry.sha256 === null) {
      deleted.push(rel);
    } else if (!baseEntry && (curEntry?.status === "??" || curEntry?.status.startsWith("A"))) {
      added.push(rel);
    } else if (curEntry || committedFiles.has(rel)) {
      modified.push(rel);
    } else if (baseEntry) {
      // File was dirty at baseline and reverted/restored by child.
      modified.push(rel);
    }
  }

  const allChanged = [...new Set([...added, ...modified, ...deleted])].toSorted();
  const { insertions, deletions } = parseNumstatTotals(
    resolved,
    new Set(allChanged),
    baseline.headCommit,
  );
  return { added, modified, deleted, allChanged, insertions, deletions };
}

const pendingDirtySyncs = new Map<ThreadId, { readonly parentCwd: string }>();
const workspaceBaselines = new Map<ThreadId, WorkspaceBaselineSnapshot>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_REGISTRY_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export const registerPendingDirtySync = (threadId: ThreadId, parentCwd: string): void => {
  setBounded(pendingDirtySyncs, threadId, { parentCwd });
};

export const consumePendingDirtySync = (
  threadId: ThreadId,
): { readonly parentCwd: string } | undefined => {
  const found = pendingDirtySyncs.get(threadId);
  if (found) pendingDirtySyncs.delete(threadId);
  return found;
};

export const recordWorkspaceBaseline = (
  threadId: ThreadId,
  baseline: WorkspaceBaselineSnapshot,
): void => {
  setBounded(workspaceBaselines, threadId, baseline);
};

export const getWorkspaceBaseline = (threadId: ThreadId): WorkspaceBaselineSnapshot | undefined =>
  workspaceBaselines.get(threadId);
