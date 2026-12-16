// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ThreadId } from "@coop-code/contracts";
import * as HostProcess from "@coop-code/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import * as SpawnWorker from "../process/SpawnWorker.ts";

const DEFAULT_DIRTY_SYNC_MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_REGISTRY_ENTRIES = 512;

export interface WorkspaceBaselineFileEntry {
  readonly status: string;
  /** SHA-256, a stat fingerprint above the read cap, or null for absent/unsafe files. */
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

interface GitOptions {
  readonly runGit?: (cwd: string, args: ReadonlyArray<string>) => Effect.Effect<string | null>;
}

const MAX_GIT_BYTES = 16 * 1024 * 1024;

const spawnGit = Effect.fn("WorktreeDirtySync.spawnGit")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const isWindows = (yield* HostProcess.Platform) === "win32";
  return yield* Effect.callback<string | null>((resume) => {
    const child = isWindows
      ? SpawnWorker.spawnPiped("git", args, { cwd, windowsHide: true })
      : NodeChildProcess.spawn("git", args, { cwd, stdio: "pipe" });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const ignoreError = () => {};
    const onStdout = (chunk: Buffer) => collect(chunk, true);
    const onStderr = (chunk: Buffer) => collect(chunk, false);
    const cleanupStreams = (destroyStreams: boolean) => {
      child.stdout.off("data", onStdout);
      child.stderr.off("data", onStderr);
      child.off("error", abort);
      child.on("error", ignoreError);
      child.stdout.off("error", abort);
      child.stdout.on("error", ignoreError);
      child.stderr.off("error", abort);
      child.stderr.on("error", ignoreError);
      if (destroyStreams) {
        chunks.length = 0;
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }
    };
    const kill = () => {
      if (settled) return;
      settled = true;
      cleanupStreams(true);
      child.kill("SIGKILL");
    };
    const abort = () => {
      if (settled) return;
      kill();
      resume(Effect.succeed(null));
    };
    const collect = (chunk: Buffer, stdout: boolean) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > MAX_GIT_BYTES) abort();
      else if (stdout) chunks.push(chunk);
    };
    child.on("error", abort);
    child.stdin.on("error", ignoreError);
    child.stdout.on("error", abort);
    child.stderr.on("error", abort);
    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);
    child.once("close", (code: number | null) => {
      if (settled) return;
      settled = true;
      const out = code === 0 ? Buffer.concat(chunks).toString("utf8") : null;
      chunks.length = 0;
      cleanupStreams(false);
      resume(Effect.succeed(out));
    });
    child.stdin.end();
    return Effect.sync(kill);
  });
});

const runGitAsync = Effect.fn("WorktreeDirtySync.runGitAsync")(
  (cwd: string, args: ReadonlyArray<string>, options?: GitOptions) =>
    Effect.suspend(() => (options?.runGit ?? spawnGit)(cwd, args)).pipe(
      Effect.timeoutOption("10 seconds"),
      Effect.map(Option.getOrNull),
      Effect.map((output) =>
        options?.runGit && output && Buffer.byteLength(output) > MAX_GIT_BYTES ? null : output,
      ),
      Effect.catchDefect(() => Effect.succeed(null)),
    ),
);

function toPosixRelative(rawPath: string): string | null {
  const normalized = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (
    normalized.length === 0 ||
    normalized.startsWith("/") ||
    /^[a-z]:/i.test(normalized) ||
    normalized.split("/").some((seg) => seg === ".." || seg.toLowerCase() === ".git")
  ) {
    return null;
  }
  return normalized;
}

async function hashFileOrNull(absPath: string): Promise<string | null> {
  try {
    const stat = await NodeFS.promises.lstat(absPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    if (stat.size > DEFAULT_DIRTY_SYNC_MAX_FILE_BYTES) {
      return `stat:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    }
    return NodeCrypto.createHash("sha256")
      .update(await NodeFS.promises.readFile(absPath))
      .digest("hex");
  } catch {
    return null;
  }
}

interface PorcelainEntry {
  readonly relPath: string;
  readonly status: string;
  readonly deleted: boolean;
}

const readStatus = Effect.fn("WorktreeDirtySync.readStatus")(function* (
  cwd: string,
  options?: GitOptions,
) {
  const raw = yield* runGitAsync(
    cwd,
    ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"],
    options,
  );
  if (raw === null) return null;
  let headCommit: string | null = null;
  const tokens = raw.split("\0");
  const entries: Array<PorcelainEntry> = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.startsWith("# branch.oid ")) {
      const oid = token.slice("# branch.oid ".length);
      headCommit = oid === "(initial)" ? null : oid;
      continue;
    }
    // Porcelain v2 prefixes paths with fixed fields. Paths themselves may contain spaces.
    const kind = token[0];
    const fields = kind === "1" ? 8 : kind === "2" ? 9 : kind === "u" ? 10 : kind === "?" ? 1 : 0;
    if (!fields) continue;
    let offset = 0;
    for (let n = 0; n < fields; n++) offset = token.indexOf(" ", offset) + 1;
    const status = kind === "?" ? "??" : token.slice(2, 4).replaceAll(".", " ");
    if (kind === "2") {
      const origRel = toPosixRelative(tokens[++i] ?? "");
      if (origRel && status.includes("R")) {
        entries.push({ relPath: origRel, status: "D ", deleted: true });
      }
    }
    const relPath = toPosixRelative(token.slice(offset));
    if (relPath) entries.push({ relPath, status, deleted: status.includes("D") });
  }
  return { headCommit, entries };
});

function emptyBaseline(cwd: string): WorkspaceBaselineSnapshot {
  return { cwd: NodePath.resolve(cwd), headCommit: null, files: new Map() };
}

const sampleBaseline = Effect.fn("WorktreeDirtySync.sampleBaseline")(function* (
  cwd: string,
  options?: GitOptions,
): Effect.fn.Return<WorkspaceBaselineSnapshot | null> {
  const status = yield* readStatus(cwd, options);
  if (!status) return null;
  const files = yield* Effect.forEach(
    status.entries,
    (entry) =>
      Effect.promise(async () => {
        const sha256 = entry.deleted
          ? null
          : await hashFileOrNull(NodePath.resolve(cwd, entry.relPath));
        return [entry.relPath, { status: entry.status, sha256 }] as const;
      }),
    { concurrency: 8 },
  );
  return { cwd, headCommit: status.headCommit, files: new Map(files) };
});

export const captureWorkspaceBaselineSnapshot = Effect.fn(
  "WorktreeDirtySync.captureWorkspaceBaselineSnapshot",
)(function* (cwd: string, options?: GitOptions): Effect.fn.Return<WorkspaceBaselineSnapshot> {
  const baseline = yield* sampleBaseline(NodePath.resolve(cwd), options).pipe(
    Effect.catchDefect(() => Effect.succeed(null)),
  );
  return baseline ?? emptyBaseline(cwd);
});

function pathKey(path: string): string {
  if (NodePath.sep !== "\\") return NodePath.resolve(path);
  const plain = path.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
  return NodePath.resolve(plain).toLowerCase();
}

export function makeBaselineSnapshotCache(options?: GitOptions) {
  const pending = new Map<string, Deferred.Deferred<WorkspaceBaselineSnapshot>>();
  const recent = new Map<string, { snapshot: WorkspaceBaselineSnapshot; expires: number }>();
  return Effect.fn("WorktreeDirtySync.cachedBaseline")((cwd: string) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const key = pathKey(cwd);
        const now = yield* Clock.currentTimeMillis;
        const cached = recent.get(key);
        if (cached && now < cached.expires) return cached.snapshot;
        recent.delete(key);
        const running = pending.get(key);
        if (running) return yield* restore(Deferred.await(running));

        const slot = Deferred.makeUnsafe<WorkspaceBaselineSnapshot>();
        pending.set(key, slot);
        const fallback = emptyBaseline(cwd);
        const value = yield* restore(sampleBaseline(fallback.cwd, options)).pipe(
          Effect.catchDefect(() => Effect.succeed(null)),
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              const snapshot = Exit.isSuccess(exit) ? exit.value : null;
              if (snapshot) {
                const expires = (yield* Clock.currentTimeMillis) + 1500;
                setBounded(recent, key, { snapshot, expires });
              }
              pending.delete(key);
              yield* Deferred.succeed(slot, snapshot ?? fallback);
            }),
          ),
        );
        return value ?? fallback;
      }),
    ),
  );
}

function inside(root: string, path: string): boolean {
  const rel = NodePath.relative(pathKey(root), pathKey(path));
  return (
    rel !== "" && rel !== ".." && !rel.startsWith(".." + NodePath.sep) && !NodePath.isAbsolute(rel)
  );
}

async function safeDestination(root: string, dst: string): Promise<boolean> {
  if (!inside(root, dst)) return false;
  let cursor = root;
  for (const part of NodePath.relative(root, dst).split(NodePath.sep)) {
    cursor = NodePath.join(cursor, part);
    try {
      const stat = await NodeFS.promises.lstat(cursor);
      if (stat.isSymbolicLink()) return false;
      if (cursor === dst) return stat.isFile() && stat.nlink === 1;
      if (!stat.isDirectory()) return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT";
    }
  }
  return false;
}

type SyncOutcome = Exclude<keyof DirtyWorktreeSyncResult, "baseline">;

async function syncEntry(
  parent: string,
  child: string,
  entry: PorcelainEntry,
  limit: number,
): Promise<SyncOutcome | null> {
  const src = NodePath.resolve(parent, entry.relPath);
  const dst = NodePath.resolve(child, entry.relPath);
  try {
    if (!inside(parent, src) || !(await safeDestination(child, dst))) return "skippedUnsafeFiles";
    if (entry.deleted) {
      await NodeFS.promises.unlink(dst);
      return "deletedFiles";
    }
    const stat = await NodeFS.promises.lstat(src);
    if (!stat.isFile() || !inside(parent, await NodeFS.promises.realpath(src))) {
      return "skippedUnsafeFiles";
    }
    if (stat.size > limit) return "skippedLargeFiles";
    await NodeFS.promises.mkdir(NodePath.dirname(dst), { recursive: true });
    await NodeFS.promises.copyFile(src, dst);
    return "syncedFiles";
  } catch (e) {
    return entry.deleted && (e as NodeJS.ErrnoException).code === "ENOENT"
      ? null
      : "skippedUnsafeFiles";
  }
}

export const syncParentDirtyWorktreeToChild = Effect.fn(
  "WorktreeDirtySync.syncParentDirtyWorktreeToChild",
)(function* (
  input: GitOptions & {
    readonly parentCwd: string;
    readonly childWorktreePath: string;
    readonly maxFileBytes?: number | undefined;
  },
): Effect.fn.Return<DirtyWorktreeSyncResult> {
  const parent = yield* Effect.promise(() => NodeFS.promises.realpath(input.parentCwd));
  const child = yield* Effect.promise(() => NodeFS.promises.realpath(input.childWorktreePath));
  const limit = input.maxFileBytes ?? DEFAULT_DIRTY_SYNC_MAX_FILE_BYTES;
  const status = yield* readStatus(parent, input);
  const results: Record<SyncOutcome, string[]> = {
    syncedFiles: [],
    deletedFiles: [],
    skippedLargeFiles: [],
    skippedUnsafeFiles: [],
  };
  // A tracked file can be replaced by a directory or re-added as untracked.
  for (const deleted of [true, false]) {
    const entries = status?.entries.filter((entry) => entry.deleted === deleted) ?? [];
    const outcomes = yield* Effect.forEach(
      entries,
      (entry) => Effect.promise(() => syncEntry(parent, child, entry, limit)),
      { concurrency: 8 },
    );
    outcomes.forEach((outcome, index) => {
      if (outcome) results[outcome].push(entries[index]!.relPath);
    });
  }
  const baseline = yield* captureWorkspaceBaselineSnapshot(child, input);
  return { ...results, baseline };
});

const parseNumstatTotals = Effect.fn("WorktreeDirtySync.parseNumstatTotals")(function* (
  cwd: string,
  files: ReadonlySet<string>,
  baseCommit: string | null,
  options?: GitOptions,
) {
  if (files.size === 0) return { insertions: 0, deletions: 0 };
  const raw = yield* runGitAsync(
    cwd,
    baseCommit ? ["diff", "--numstat", baseCommit] : ["diff", "--numstat"],
    options,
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
});

export const computeNetWorkspaceChanges = Effect.fn("WorktreeDirtySync.computeNetWorkspaceChanges")(
  function* (
    baseline: WorkspaceBaselineSnapshot,
    currentCwd = baseline.cwd,
    options?: GitOptions,
  ): Effect.fn.Return<NetWorkspaceChanges> {
    const resolved = NodePath.resolve(currentCwd);
    const current = yield* sampleBaseline(resolved, options).pipe(
      Effect.catchDefect(() => Effect.succeed(null)),
    );
    if (!current)
      return { added: [], modified: [], deleted: [], allChanged: [], insertions: 0, deletions: 0 };
    const committedFiles = new Set<string>();
    if (baseline.headCommit && current.headCommit && baseline.headCommit !== current.headCommit) {
      const raw = yield* runGitAsync(
        resolved,
        ["diff", "--name-only", baseline.headCommit, "HEAD"],
        options,
      );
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
      if (
        curEntry &&
        baseEntry &&
        curEntry.sha256 === baseEntry.sha256 &&
        !committedFiles.has(rel)
      ) {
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
    const { insertions, deletions } = yield* parseNumstatTotals(
      resolved,
      new Set(allChanged),
      baseline.headCommit,
      options,
    );
    return { added, modified, deleted, allChanged, insertions, deletions };
  },
);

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
