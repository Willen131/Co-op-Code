// @effect-diagnostics nodeBuiltinImport:off - File identity checks use native directory and file handles.
import * as NodeFSP from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HostProcess from "@coop-code/shared/HostProcess";
import type {
  MobileFileMode,
  MobileFileRequest,
  ProjectId,
  ProjectMutation,
} from "@coop-code/contracts";
import * as ServerConfig from "../config.ts";
import * as MobileAccess from "./MobileAccess.ts";
const privateName =
  /^(?:\.|AppData$|Library$|proc$|sys$|dev$|id_(?:rsa|ed25519|ecdsa|dsa)(?:$|\.)|credentials?(?:\.|$)|secrets?(?:\.|$)|(?:con|conin\$|conout\$|clock\$|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\.|$))|\.(?:key|pem|pfx|p12|kdbx|sqlite)(?:$|-)/iu;
const unsafePartChars = /[:\\/\0-\x1f~]|[. ]$/u;
const uncPrefix = /^(?:\\\\|\/\/)/u;
const nameCollator = new Intl.Collator();
const safePart = (part: string) => !!part && !privateName.test(part) && !unsafePartChars.test(part);
export const isSafeMobileEntryName = safePart;
const local = (name: string) => NodePath.isAbsolute(name) && !uncPrefix.test(name);
const normalizeForContainment = (value: string, caseInsensitive: boolean) =>
  caseInsensitive ? NodePath.resolve(value).toLowerCase() : NodePath.resolve(value);
const within = (root: string, file: string, caseInsensitive: boolean) => {
  const rel = NodePath.relative(
    normalizeForContainment(root, caseInsensitive),
    normalizeForContainment(file, caseInsensitive),
  );
  return !NodePath.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + NodePath.sep);
};
class SharedFileUnavailable extends Schema.TaggedError<SharedFileUnavailable>()(
  "SharedFileUnavailable",
  {},
) {}
const deny = () => {
  throw new Error("Unavailable file");
};
const maxBytes = 16 * 1024 * 1024;
const maxListEntries = 10_000;
const maxListScanEntries = 50_000;

type SharedFileResult = {
  readonly entries?: Array<{ readonly name: string; readonly directory: boolean }>;
  readonly location?: { readonly root: string; readonly path: string; readonly directory: boolean };
  readonly size?: number;
  readonly revision?: string;
  readonly bytes?: Uint8Array;
};

type SharedTarget = {
  readonly sharedRoot: string;
  readonly parts: readonly string[];
  readonly candidate: string;
  readonly internals: readonly string[];
  readonly targetStat: NodeFS.BigIntStats | undefined;
  readonly verify: () => Promise<void>;
};

const CANONICAL_ROOT_CACHE_TTL_MS = 2_000;
const CANONICAL_ROOT_CACHE_MAX = 128;
const canonicalRootCache = new Map<
  string,
  { readonly expiresAt: number; readonly canonical: string }
>();
const VERIFIED_PARENT_CACHE_TTL_MS = 2_000;
const VERIFIED_PARENT_CACHE_MAX = 128;
const verifiedParentCache = new Map<
  string,
  {
    readonly expiresAt: number;
    readonly dev: bigint;
    readonly ino: bigint;
    readonly ctimeNs: bigint;
  }
>();

async function verifyAncestorDirectory(
  root: string,
  parentParts: readonly string[],
): Promise<string | undefined> {
  if (parentParts.length === 0) return undefined;
  if (parentParts.length === 1) {
    const stat = await NodeFSP.lstat(NodePath.join(root, parentParts[0]!));
    if (stat.isSymbolicLink() || !stat.isDirectory()) return deny();
    return undefined;
  }
  const parentDir = NodePath.join(root, ...parentParts);
  const cacheKey = `${root}\0${parentDir}`;
  // @effect-diagnostics-next-line globalDate:off - Pure Promise helper outside Effect runtime.
  const now = Date.now();
  const cached = verifiedParentCache.get(cacheKey);
  if (cached !== undefined && now < cached.expiresAt) {
    let parentStat: NodeFS.BigIntStats;
    try {
      parentStat = await NodeFSP.lstat(parentDir, { bigint: true });
    } catch {
      verifiedParentCache.delete(cacheKey);
      return deny();
    }
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      verifiedParentCache.delete(cacheKey);
      return deny();
    }
    if (
      parentStat.dev === cached.dev &&
      parentStat.ino === cached.ino &&
      parentStat.ctimeNs === cached.ctimeNs
    ) {
      verifiedParentCache.delete(cacheKey);
      verifiedParentCache.set(cacheKey, cached);
      return cacheKey;
    }
    verifiedParentCache.delete(cacheKey);
  }
  let ancestor = root;
  let lastStat: NodeFS.BigIntStats | undefined;
  for (let i = 0; i < parentParts.length; i++) {
    ancestor = NodePath.join(ancestor, parentParts[i]!);
    if (i === parentParts.length - 1) {
      const stat = await NodeFSP.lstat(ancestor, { bigint: true });
      if (stat.isSymbolicLink() || !stat.isDirectory()) return deny();
      lastStat = stat;
    } else {
      const stat = await NodeFSP.lstat(ancestor);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return deny();
    }
  }
  const parentReal = await NodeFSP.realpath(ancestor);
  if (NodePath.relative(parentReal, ancestor) !== "") return deny();
  if (lastStat !== undefined && lastStat.ino !== 0n) {
    verifiedParentCache.delete(cacheKey);
    verifiedParentCache.set(cacheKey, {
      expiresAt: now + VERIFIED_PARENT_CACHE_TTL_MS,
      dev: lastStat.dev,
      ino: lastStat.ino,
      ctimeNs: lastStat.ctimeNs,
    });
    if (verifiedParentCache.size > VERIFIED_PARENT_CACHE_MAX) {
      const oldest = verifiedParentCache.keys().next().value;
      if (oldest !== undefined) verifiedParentCache.delete(oldest);
    }
    return cacheKey;
  }
  return undefined;
}

const isMissingPathError = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

async function resolveNearestRealPath(
  normalized: string,
): Promise<{ readonly canonical: string; readonly existed: boolean }> {
  try {
    return { canonical: await NodeFSP.realpath(normalized), existed: true };
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
    const trailing: Array<string> = [];
    let current = normalized;
    while (true) {
      const parent = NodePath.dirname(current);
      if (parent === current) return { canonical: normalized, existed: false };
      trailing.push(NodePath.basename(current));
      try {
        const realParent = await NodeFSP.realpath(parent);
        return {
          canonical: NodePath.join(realParent, ...trailing.toReversed()),
          existed: false,
        };
      } catch (parentError) {
        if (!isMissingPathError(parentError)) throw parentError;
        current = parent;
      }
    }
  }
}

async function resolveVerifiedRoot(dir: string, verifyAncestors: boolean): Promise<string> {
  const normalized = NodePath.resolve(dir);
  const cacheKey = `${verifyAncestors ? "1" : "0"}:${normalized}`;
  // @effect-diagnostics-next-line globalDate:off - Pure Promise helper outside Effect runtime.
  const now = Date.now();
  const cached = canonicalRootCache.get(cacheKey);
  if (cached !== undefined && now < cached.expiresAt) {
    return cached.canonical;
  }
  if (verifyAncestors) {
    let ancestor = NodePath.parse(normalized).root;
    for (const part of NodePath.relative(ancestor, normalized)
      .split(NodePath.sep)
      .filter(Boolean)) {
      ancestor = NodePath.join(ancestor, part);
      if ((await NodeFSP.lstat(ancestor)).isSymbolicLink()) return deny();
    }
    const canonical = await NodeFSP.realpath(normalized);
    if (NodePath.relative(canonical, normalized) !== "") return deny();
    canonicalRootCache.delete(cacheKey);
    canonicalRootCache.set(cacheKey, { expiresAt: now + CANONICAL_ROOT_CACHE_TTL_MS, canonical });
    if (canonicalRootCache.size > CANONICAL_ROOT_CACHE_MAX) {
      const oldest = canonicalRootCache.keys().next().value;
      if (oldest !== undefined) canonicalRootCache.delete(oldest);
    }
    return canonical;
  }
  const { canonical, existed } = await resolveNearestRealPath(normalized);
  if (existed) {
    canonicalRootCache.delete(cacheKey);
    canonicalRootCache.set(cacheKey, { expiresAt: now + CANONICAL_ROOT_CACHE_TTL_MS, canonical });
    if (canonicalRootCache.size > CANONICAL_ROOT_CACHE_MAX) {
      const oldest = canonicalRootCache.keys().next().value;
      if (oldest !== undefined) canonicalRootCache.delete(oldest);
    }
  }
  return canonical;
}

async function resolveVerifiedTarget(
  access: { mode: MobileFileMode; roots: readonly string[] },
  roots: readonly string[],
  input: typeof MobileFileRequest.Type,
  internalDirs: readonly string[],
  caseInsensitive: boolean,
): Promise<SharedTarget> {
  const sharedRoot =
    input.action === "locate"
      ? local(input.path) &&
        roots
          .filter((root) => within(root, input.path, caseInsensitive))
          .sort((a, b) => b.length - a.length)[0]
      : input.root;
  if (!sharedRoot || !roots.includes(sharedRoot)) return deny();
  const relative =
    input.action === "locate"
      ? NodePath.relative(sharedRoot, input.path).split(NodePath.sep).join("/")
      : (input.path ?? "");
  const parts = relative ? relative.split("/") : [];
  if (!parts.every(safePart)) return deny();
  const [root, ...internals] = await Promise.all([
    resolveVerifiedRoot(sharedRoot, true),
    ...internalDirs.map((dir) => resolveVerifiedRoot(dir, false)),
  ]);
  // Check relative ancestor components before realpath can follow a junction.
  const parentCacheKey = await verifyAncestorDirectory(root, parts.slice(0, -1));
  const candidate = NodePath.join(root, ...parts);
  let targetStat: NodeFS.BigIntStats | undefined;
  if (parts.length > 0) {
    targetStat = await NodeFSP.lstat(candidate, { bigint: true });
    if (targetStat.isSymbolicLink()) return deny();
  }
  let verifiedOnce = false;
  const verify = async () => {
    const real = await NodeFSP.realpath(candidate);
    if (verifiedOnce && real === candidate) return;
    if (
      !local(real) ||
      NodePath.relative(real, candidate) !== "" ||
      !within(root, real, caseInsensitive) ||
      internals.some((internal) => within(internal, real, caseInsensitive)) ||
      real
        .slice((access.mode === "global" ? NodePath.parse(real).root : root).length)
        .split(NodePath.sep)
        .filter(Boolean)
        .some((part) => !safePart(part))
    ) {
      if (parentCacheKey !== undefined) verifiedParentCache.delete(parentCacheKey);
      return deny();
    }
    verifiedOnce = true;
  };
  await verify();
  return { sharedRoot, parts, candidate, internals, targetStat, verify };
}

async function readVerifiedFile(
  target: SharedTarget,
  input: typeof MobileFileRequest.Type,
): Promise<SharedFileResult> {
  const { candidate, verify } = target;
  const before = target.targetStat ?? (await NodeFSP.lstat(candidate, { bigint: true }));
  if (
    !before.isFile() ||
    before.nlink !== 1n ||
    (input.action === "read" && before.size > BigInt(maxBytes))
  )
    return deny();
  const handle = await NodeFSP.open(
    candidate,
    NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.nlink !== 1n ||
      opened.size > BigInt(Number.MAX_SAFE_INTEGER) ||
      (input.action === "read" && opened.size > BigInt(maxBytes))
    )
      return deny();
    const size = Number(opened.size);
    const revision = [opened.dev, opened.ino, opened.size, opened.ctimeNs, opened.mtimeNs].join(
      ".",
    );
    if (input.action === "stat") {
      const [, after] = await Promise.all([verify(), NodeFSP.lstat(candidate, { bigint: true })]);
      if (
        after.dev !== opened.dev ||
        after.ino !== opened.ino ||
        after.nlink !== 1n ||
        after.ctimeNs !== opened.ctimeNs
      )
        return deny();
      return { size, revision };
    }
    const start = input.action === "chunk" ? input.offset : 0;
    if (input.action === "chunk" && (input.revision !== revision || start > size)) return deny();
    const bytes = Buffer.allocUnsafe(
      input.action === "chunk" ? Math.min(input.length, size - start) : size,
    );
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, start + offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const [, after] = await Promise.all([verify(), NodeFSP.lstat(candidate, { bigint: true })]);
    if (
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      after.nlink !== 1n ||
      after.ctimeNs !== opened.ctimeNs ||
      offset !== bytes.length
    )
      return deny();
    return { bytes };
  } finally {
    await handle.close();
  }
}

export const browseSharedFiles = Effect.fn("MobileAccess.browseSharedFiles")(function* (
  access: { mode: MobileFileMode; roots: readonly string[] },
  input: typeof MobileFileRequest.Type,
  stateDir: string,
  extraInternalDirs: readonly string[] = [],
) {
  const caseInsensitive = (yield* HostProcess.Platform) === "win32";
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const internalDirs = [
    ...new Set(
      [
        stateDir,
        ...extraInternalDirs,
        ...(Option.isSome(serverConfig) &&
        normalizeForContainment(serverConfig.value.stateDir, caseInsensitive) ===
          normalizeForContainment(stateDir, caseInsensitive)
          ? [serverConfig.value.secretsDir, serverConfig.value.logsDir]
          : []),
      ].map((dir) => NodePath.resolve(dir)),
    ),
  ];
  return yield* Effect.tryPromise({
    try: async (): Promise<SharedFileResult> => {
      const roots = access.roots.filter(local);
      if (input.action === "roots")
        return { entries: roots.map((name) => ({ name, directory: true })) };
      const target = await resolveVerifiedTarget(
        access,
        roots,
        input,
        internalDirs,
        caseInsensitive,
      );
      if (input.action === "locate") {
        const [stat] = await Promise.all([NodeFSP.lstat(target.candidate), target.verify()]);
        if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1)) return deny();
        return {
          location: {
            root: target.sharedRoot,
            path: target.parts.join("/"),
            directory: stat.isDirectory(),
          },
        };
      }
      if (input.action === "list") {
        const mayContainInternal = target.internals.some((internal) =>
          within(target.candidate, internal, caseInsensitive),
        );
        const entries: Array<{ readonly name: string; readonly directory: boolean }> = [];
        const dir = await NodeFSP.opendir(target.candidate);
        try {
          let scanned = 0;
          while (scanned < maxListScanEntries) {
            const entry = await dir.read();
            if (entry === null) break;
            scanned += 1;
            const isDirectory = entry.isDirectory();
            if (!isDirectory && !entry.isFile()) continue;
            if (!safePart(entry.name)) continue;
            if (
              mayContainInternal &&
              target.internals.some((internal) =>
                within(internal, NodePath.join(target.candidate, entry.name), caseInsensitive),
              )
            ) {
              continue;
            }
            entries.push({ name: entry.name, directory: isDirectory });
          }
        } finally {
          await dir.close();
        }
        entries.sort(
          (a, b) =>
            Number(b.directory) - Number(a.directory) || nameCollator.compare(a.name, b.name),
        );
        if (entries.length > maxListEntries) entries.length = maxListEntries;
        await target.verify();
        return { entries };
      }
      return await readVerifiedFile(target, input);
    },
    catch: () => new SharedFileUnavailable(),
  });
});

export const isAllowedMobileSharedTarget = Effect.fnUntraced(function* (
  targetPath: string,
  expectedKind: "file" | "directory",
) {
  const mobile = yield* Effect.serviceOption(MobileAccess.MobileAccess);
  if (Option.isNone(mobile)) return false;
  const fileAccess = yield* mobile.value.fileAccess;
  const config = yield* ServerConfig.ServerConfig;
  const located = yield* browseSharedFiles(
    fileAccess,
    { action: "locate", path: targetPath },
    config.stateDir,
    [config.secretsDir, config.logsDir],
  ).pipe(Effect.option);
  if (Option.isNone(located) || !("location" in located.value) || !located.value.location) {
    return false;
  }
  return expectedKind === "directory"
    ? located.value.location.directory === true
    : located.value.location.directory === false;
});

const expandMobileTilde = (value: string, home: string, path: Path.Path) =>
  value === "~"
    ? home
    : value.startsWith("~/") || value.startsWith("~\\")
      ? path.join(home, value.slice(2))
      : value;

export const isMobileProjectMutationAllowed = Effect.fnUntraced(function* <E>(
  mutation: ProjectMutation,
  getProjectById: (
    projectId: ProjectId,
  ) => Effect.Effect<Option.Option<{ readonly workspaceRoot: string }>, E>,
) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const resolveTarget = (raw: string, baseDir?: string): string | null => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    const expanded = expandMobileTilde(trimmed, home, path);
    if (path.isAbsolute(expanded)) return path.resolve(expanded);
    if (baseDir !== undefined && path.isAbsolute(baseDir)) {
      return path.resolve(baseDir, expanded);
    }
    return null;
  };

  switch (mutation.type) {
    case "project.create": {
      const target = resolveTarget(mutation.workspaceRoot);
      return target !== null && (yield* isAllowedMobileSharedTarget(target, "directory"));
    }
    case "project.update": {
      const existing = yield* getProjectById(mutation.projectId).pipe(
        Effect.orElseSucceed(() => Option.none()),
      );
      if (Option.isNone(existing)) return false;
      const existingRoot = resolveTarget(existing.value.workspaceRoot);
      if (
        existingRoot === null ||
        !(yield* isAllowedMobileSharedTarget(existingRoot, "directory"))
      ) {
        return false;
      }
      let baseWorkspaceRoot = existingRoot;
      if (mutation.workspaceRoot !== undefined) {
        const target = resolveTarget(mutation.workspaceRoot);
        if (target === null || !(yield* isAllowedMobileSharedTarget(target, "directory"))) {
          return false;
        }
        baseWorkspaceRoot = target;
      }
      if (
        mutation.faviconPath !== undefined &&
        mutation.faviconPath !== null &&
        mutation.faviconPath.trim().length > 0
      ) {
        const faviconTarget = resolveTarget(mutation.faviconPath, baseWorkspaceRoot);
        if (
          faviconTarget === null ||
          !(yield* isAllowedMobileSharedTarget(faviconTarget, "file"))
        ) {
          return false;
        }
      }
      return true;
    }
    case "project.delete": {
      const existing = yield* getProjectById(mutation.projectId).pipe(
        Effect.orElseSucceed(() => Option.none()),
      );
      if (Option.isNone(existing)) return false;
      const target = resolveTarget(existing.value.workspaceRoot);
      return target !== null && (yield* isAllowedMobileSharedTarget(target, "directory"));
    }
  }
});
