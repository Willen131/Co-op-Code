import { ProviderDriverKind, type CodexSettings } from "@coop-code/contracts";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as PlatformError from "effect/PlatformError";

import { expandHomePath } from "@coop-code/provider-core/server/pathExpansion";
import { tokenizeCliArgs } from "@coop-code/shared/cliArgs";
import * as HostProcess from "@coop-code/shared/HostProcess";
import {
  createShadowLink,
  healShadowLocalEntries,
  isShadowUnlinkableEntry,
  readShadowManifest,
  refreshShadowMirror,
  resolveShadowLinkKind,
  writeShadowManifest,
  type ShadowFileStamp,
} from "./shadowHomeSync.ts";

export interface CodexHomeLayout {
  readonly mode: "direct" | "authOverlay";
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string | undefined;
  readonly continuationKey: string;
}

const KNOWN_SHARED_DIRECTORIES = [
  "sessions",
  "archived_sessions",
  "sqlite",
  "shell_snapshots",
  "worktrees",
  "skills",
  "plugins",
  "cache",
  "logs",
  "mcp-oauth-locks",
  "thread-writer-locks",
] as const;
const KNOWN_SHARED_DIRECTORY_NAMES: ReadonlySet<string> = new Set(KNOWN_SHARED_DIRECTORIES);

// auth.lock guards the shadow home's private auth.json.
const PRIVATE_ENTRY_NAMES = new Set(["auth.json", "auth.lock", "models_cache.json"]);
// Finder maintains metadata separately for each directory, including shadow homes.
const SHADOW_LOCAL_ENTRY_NAMES = new Set(["log", "memories", "tmp", ".DS_Store"]);
// Shadow homes may create local runtime locks first; replace them with shared links because they guard shared state.
const REPLACEABLE_SHARED_RUNTIME_ENTRIES = new Set([
  "mcp-oauth-locks",
  "thread-writer-locks",
  ".sqlite-maintenance.lock",
]);

function resolveHomePath(path: Path.Path, home: string, value: string | undefined): string {
  const expanded =
    value && value.trim().length > 0 ? expandHomePath(value, home) : path.join(home, ".codex");
  return path.resolve(expanded);
}

export const resolveCodexHomeLayout = Effect.fn("resolveCodexHomeLayout")(function* (
  config: CodexSettings,
): Effect.fn.Return<CodexHomeLayout, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const sharedHomePath = resolveHomePath(path, home, config.homePath);
  const shadowHomePath = config.shadowHomePath.trim();
  if (shadowHomePath.length === 0) {
    return {
      mode: "direct",
      sharedHomePath,
      effectiveHomePath: config.homePath.trim().length > 0 ? sharedHomePath : undefined,
      continuationKey: `codex:home:${sharedHomePath}`,
    };
  }

  const effectiveHomePath = path.resolve(expandHomePath(shadowHomePath, home));
  return {
    mode: "authOverlay",
    sharedHomePath,
    effectiveHomePath,
    continuationKey: `codex:home:${sharedHomePath}`,
  };
});

// Codex accepts bundled plugins only from this path under CODEX_HOME. The shared
// config names the original home, so shadow homes must override it through their .tmp link.
const BUNDLED_MARKETPLACE = "openai-bundled";

const quoteCliArg = (value: string) => `"${value.replace(/["\\$`]/g, "\\$&")}"`;

export function codexHomeLaunchArgs(path: Path.Path, layout: CodexHomeLayout, launchArgs: string) {
  const homePath = layout.effectiveHomePath;
  if (layout.mode !== "authOverlay" || homePath === undefined) return launchArgs;
  const source = path.join(homePath, ".tmp", "bundled-marketplaces", BUNDLED_MARKETPLACE);
  const setting = `marketplaces.${BUNDLED_MARKETPLACE}.source=${JSON.stringify(source)}`;
  const override = `-c ${quoteCliArg(setting)}`;
  // User launch args come last so an explicit source still wins.
  return launchArgs.length > 0 ? `${override} ${launchArgs}` : override;
}

const CodexShadowHomeContext = {
  sharedHomePath: Schema.String,
  effectiveHomePath: Schema.String,
};

export class CodexShadowHomeFileSystemError extends Schema.TaggedError<CodexShadowHomeFileSystemError>()(
  "CodexShadowHomeFileSystemError",
  {
    ...CodexShadowHomeContext,
    operation: Schema.Literals([
      "readLink",
      "makeDirectory",
      "readDirectory",
      "remove",
      "symlink",
      "stat",
      "copyFile",
      "writeFile",
      "rename",
    ]),
    path: Schema.String,
    targetPath: Schema.optional(Schema.String),
    entryName: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const target = this.targetPath === undefined ? "" : ` to '${this.targetPath}'`;
    return `Codex shadow home filesystem operation '${this.operation}' failed for '${this.path}'${target}.`;
  }
}

export class CodexShadowHomePathConflictError extends Schema.TaggedError<CodexShadowHomePathConflictError>()(
  "CodexShadowHomePathConflictError",
  CodexShadowHomeContext,
) {
  override get message(): string {
    return `Codex shadow home path '${this.effectiveHomePath}' must be different from the shared home path '${this.sharedHomePath}'.`;
  }
}

export class CodexShadowHomeEntryConflictError extends Schema.TaggedError<CodexShadowHomeEntryConflictError>()(
  "CodexShadowHomeEntryConflictError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    linkPath: Schema.String,
    targetPath: Schema.String,
  },
) {
  override get message(): string {
    return `Cannot create Codex shadow home entry '${this.entryName}' because '${this.linkPath}' already exists and is not a symlink.`;
  }
}

export class CodexShadowHomePrivateEntrySymlinkError extends Schema.TaggedError<CodexShadowHomePrivateEntrySymlinkError>()(
  "CodexShadowHomePrivateEntrySymlinkError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    path: Schema.String,
  },
) {
  override get message(): string {
    return `Codex shadow home private entry '${this.entryName}' at '${this.path}' must be a real file, not a symlink.`;
  }
}

export const CodexShadowHomeError = Schema.Union([
  CodexShadowHomeFileSystemError,
  CodexShadowHomePathConflictError,
  CodexShadowHomeEntryConflictError,
  CodexShadowHomePrivateEntrySymlinkError,
]);
export type CodexShadowHomeError = typeof CodexShadowHomeError.Type;

interface ShadowManifestState {
  readonly entries: Record<string, ShadowFileStamp>;
  changed: boolean;
}

type LinkState =
  | {
      readonly _tag: "Missing";
    }
  | {
      readonly _tag: "NotSymlink";
    }
  | {
      readonly _tag: "Symlink";
      readonly target: string;
    };

function isNotSymlinkError(error: PlatformError.PlatformError): boolean {
  const cause = error.reason.cause;
  return (
    error.reason._tag === "Unknown" &&
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "EINVAL"
  );
}

const readLinkState = Effect.fn("CodexHomeLayout.readLinkState")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly linkPath: string;
}): Effect.fn.Return<LinkState, CodexShadowHomeError> {
  return yield* input.fileSystem.readLink(input.linkPath).pipe(
    Effect.map((target): LinkState => ({ _tag: "Symlink", target })),
    Effect.catchTags({
      PlatformError: (cause) => {
        if (cause.reason._tag === "NotFound") {
          return Effect.succeed<LinkState>({ _tag: "Missing" });
        }
        if (isNotSymlinkError(cause)) {
          return Effect.succeed<LinkState>({ _tag: "NotSymlink" });
        }
        return new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "readLink",
          path: input.linkPath,
          entryName: input.entryName,
          cause,
        });
      },
    }),
  );
});

const removePrivateSymlink = Effect.fn("CodexHomeLayout.removePrivateSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const privatePath = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath: privatePath,
  });
  if (state._tag === "Symlink") {
    yield* input.fileSystem.remove(privatePath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: privatePath,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
  }
});

const ensureSymlink = Effect.fn("CodexHomeLayout.ensureSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly manifest: ShadowManifestState;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const target = path.join(input.sharedHomePath, input.entryName);
  const link = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath: link,
  });

  const createLink = Effect.gen(function* () {
    const fallbackKind = KNOWN_SHARED_DIRECTORY_NAMES.has(input.entryName) ? "directory" : "file";
    const kind = yield* resolveShadowLinkKind(target, fallbackKind);
    const result = yield* createShadowLink({ target, link, kind });
    if (result._tag === "Mirrored") {
      input.manifest.entries[input.entryName] = result.stamp;
      input.manifest.changed = true;
    }
  }).pipe(
    Effect.provideService(FileSystem.FileSystem, input.fileSystem),
    Effect.catchTags({
      PlatformError: (cause) =>
        new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "symlink",
          path: link,
          targetPath: target,
          entryName: input.entryName,
          cause,
        }),
    }),
  );

  if (state._tag === "NotSymlink") {
    const recorded = input.manifest.entries[input.entryName];
    if (recorded !== undefined) {
      return yield* refreshShadowMirror({ source: target, link, recorded }).pipe(
        Effect.provideService(FileSystem.FileSystem, input.fileSystem),
        Effect.map((refreshed) => {
          if (refreshed._tag === "Unchanged") return;
          if (refreshed._tag === "Updated") {
            input.manifest.entries[input.entryName] = refreshed.stamp;
          } else {
            delete input.manifest.entries[input.entryName];
          }
          input.manifest.changed = true;
        }),
        Effect.catch((error) =>
          Effect.logWarning("Codex shadow home mirror could not be refreshed.", {
            path: link,
            error,
          }),
        ),
      );
    }
    if (!REPLACEABLE_SHARED_RUNTIME_ENTRIES.has(input.entryName)) {
      return yield* new CodexShadowHomeEntryConflictError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName: input.entryName,
        linkPath: link,
        targetPath: target,
      });
    }

    if (input.entryName === "thread-writer-locks") {
      const lockNames = yield* input.fileSystem.readDirectory(link).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new CodexShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "readDirectory",
              path: link,
              entryName: input.entryName,
              cause,
            }),
        }),
      );
      // Codex deletes a thread lock on release, so one that is left may still guard a live
      // writer. Keep the local directory until a later setup finds none.
      if (lockNames.some((name) => name.endsWith(".lock") && name !== ".coordination.lock")) {
        return yield* Effect.logWarning(
          "Codex shadow home still has thread writer locks; it will share them on a later setup.",
          { path: link },
        );
      }
    }

    yield* input.fileSystem.remove(link, { recursive: true }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: link,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
    return yield* createLink;
  }

  if (state._tag === "Missing") {
    return yield* createLink;
  }

  const resolvedExisting = path.resolve(path.dirname(link), state.target);
  if (resolvedExisting !== target) {
    yield* input.fileSystem.remove(link).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: link,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
    yield* createLink;
  }
});

const ensureShadowAuthIsPrivate = Effect.fn("CodexHomeLayout.ensureShadowAuthIsPrivate")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    const entryName = "auth.json";
    const authPath = path.join(input.effectiveHomePath, entryName);
    const state = yield* readLinkState({
      ...input,
      entryName,
      linkPath: authPath,
    });
    if (state._tag === "Symlink") {
      return yield* new CodexShadowHomePrivateEntrySymlinkError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName,
        path: authPath,
      });
    }
  },
);

const isolatedSettings = new Set([
  "openai_base_url",
  "model_provider",
  "model_catalog_json",
  "model_context_window",
  "experimental_realtime_webrtc_call_base_url",
]);

function sanitizeConfig(source: string) {
  // Keep complete logical statements together, including multi-line strings and nested arrays.
  const tokens =
    /"""(?:\\[\s\S]|"(?!"")|[^"\\])*?"""|"([^"\\\n]|\\.)*"|'''[\s\S]*?'''|'[^'\n]*'|#[^\n]*|[[\]{}\n]/gu;
  let depth = 0;
  let start = 0;
  let topLevel = true;
  let stripTable = false;
  const kept: string[] = [];
  function statement(end: number) {
    const raw = source.slice(start, end);
    start = end;
    const line = raw.trimStart();
    if (line.startsWith("[")) {
      topLevel = false;
      stripTable =
        /^\[\[?\s*(?:"hooks"|'hooks'|hooks)\s*\.\s*(?:"Interrupt"|'Interrupt'|Interrupt|"state"|'state'|state)\s*[\].]/u.test(
          line,
        );
    }
    const key = topLevel && /^(?:"([^"]+)"|'([^']+)'|([\w-]+))\s*=/u.exec(line);
    if (!stripTable && !(key && isolatedSettings.has(key[1] ?? key[2] ?? key[3]!))) kept.push(raw);
  }
  for (const token of source.matchAll(tokens)) {
    if (token[0] === "[" || token[0] === "{") depth++;
    else if (token[0] === "]" || token[0] === "}") depth--;
    else if (token[0] === "\n" && depth === 0) statement(token.index + 1);
  }
  statement(source.length);
  return kept.join("");
}

const configStamps = new Map<string, { source: string; mtimeMs: number; size: bigint }>();
const syncConfig = Effect.fn("CodexHomeLayout.syncConfig")(function* (
  sharedHomePath: string,
  effectiveHomePath: string,
  hasSource: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entryName = "config.toml";
  const source = path.join(sharedHomePath, entryName);
  const linkPath = path.join(effectiveHomePath, entryName);
  const state = yield* readLinkState({
    fileSystem: fs,
    sharedHomePath,
    effectiveHomePath,
    entryName,
    linkPath,
  });
  yield* Effect.gen(function* () {
    if (!hasSource) {
      if (state._tag !== "Missing") yield* fs.remove(linkPath);
      configStamps.delete(linkPath);
      return;
    }
    const info = yield* fs.stat(source);
    const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
    const stamp = configStamps.get(linkPath);
    if (
      state._tag === "NotSymlink" &&
      stamp?.source === source &&
      stamp.mtimeMs === mtimeMs &&
      stamp.size === info.size
    )
      return;
    const contents = sanitizeConfig(yield* fs.readFileString(source));
    const tmp = yield* fs.makeTempFileScoped({ directory: effectiveHomePath });
    yield* fs.writeFileString(tmp, contents);
    yield* fs.rename(tmp, linkPath);
    if (mtimeMs !== undefined) configStamps.set(linkPath, { source, mtimeMs, size: info.size });
  }).pipe(
    Effect.scoped,
    Effect.mapError(
      (cause) =>
        new CodexShadowHomeFileSystemError({
          sharedHomePath,
          effectiveHomePath,
          path: linkPath,
          operation: "copyFile",
          cause,
        }),
    ),
  );
});

export const materializeCodexShadowHome = Effect.fn("materializeCodexShadowHome")(function* (
  layout: CodexHomeLayout,
) {
  if (layout.mode !== "authOverlay") return;
  const effectiveHomePath = layout.effectiveHomePath;
  if (!effectiveHomePath) return;
  if (layout.sharedHomePath === effectiveHomePath) {
    return yield* new CodexShadowHomePathConflictError({
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
    });
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const makeDirectory = (directoryPath: string) =>
    fileSystem.makeDirectory(directoryPath, { recursive: true }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "makeDirectory",
            path: directoryPath,
            cause,
          }),
      }),
    );

  yield* Effect.all(
    [
      makeDirectory(layout.sharedHomePath),
      makeDirectory(effectiveHomePath),
      ...KNOWN_SHARED_DIRECTORIES.map((directory) =>
        makeDirectory(path.join(layout.sharedHomePath, directory)),
      ),
    ],
    { concurrency: "unbounded" },
  );

  const sharedEntryNames = yield* fileSystem.readDirectory(layout.sharedHomePath).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        new CodexShadowHomeFileSystemError({
          sharedHomePath: layout.sharedHomePath,
          effectiveHomePath,
          operation: "readDirectory",
          path: layout.sharedHomePath,
          cause,
        }),
    }),
  );
  const entries = new Set<string>(KNOWN_SHARED_DIRECTORIES);
  for (const entryName of sharedEntryNames) {
    if (
      entryName !== "config.toml" &&
      !PRIVATE_ENTRY_NAMES.has(entryName) &&
      !SHADOW_LOCAL_ENTRY_NAMES.has(entryName) &&
      !isShadowUnlinkableEntry(entryName)
    ) {
      entries.add(entryName);
    }
  }

  const canonical = yield* Effect.forEach([layout.sharedHomePath, effectiveHomePath], (dir) =>
    fileSystem.realPath(dir),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new CodexShadowHomeFileSystemError({
          sharedHomePath: layout.sharedHomePath,
          effectiveHomePath,
          path: effectiveHomePath,
          operation: "stat",
          cause,
        }),
    ),
  );
  if (path.relative(canonical[0]!, canonical[1]!) === "")
    return yield* new CodexShadowHomePathConflictError({
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
    });
  yield* syncConfig(
    layout.sharedHomePath,
    effectiveHomePath,
    sharedEntryNames.includes("config.toml"),
  );
  yield* healShadowLocalEntries({
    sharedHomePath: layout.sharedHomePath,
    shadowHomePath: effectiveHomePath,
  });

  const manifest: ShadowManifestState = {
    entries: yield* readShadowManifest(effectiveHomePath),
    changed: false,
  };
  for (const entryName of Object.keys(manifest.entries)) {
    const linkPath = path.join(effectiveHomePath, entryName);
    const state = yield* readLinkState({
      fileSystem,
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
      entryName,
      linkPath,
    });
    const isPrivate = entryName === "config.toml" || PRIVATE_ENTRY_NAMES.has(entryName);
    if (state._tag === "NotSymlink" && !isPrivate) {
      if (entries.has(entryName)) continue;
      // The shared source is gone, so the mirror is stale.
      const removed = yield* fileSystem.remove(linkPath).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("Codex shadow home stale mirror could not be removed.", {
            path: linkPath,
            error,
          }).pipe(Effect.as(false)),
        ),
      );
      if (!removed) continue;
    }
    delete manifest.entries[entryName];
    manifest.changed = true;
  }

  yield* Effect.forEach(
    PRIVATE_ENTRY_NAMES,
    (entryName) =>
      entryName === "auth.json"
        ? Effect.void
        : removePrivateSymlink({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            entryName,
          }),
    { discard: true },
  );

  yield* Effect.forEach(
    entries,
    (entryName) => {
      if (PRIVATE_ENTRY_NAMES.has(entryName)) {
        return Effect.void;
      }
      return ensureSymlink({
        fileSystem,
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath,
        entryName,
        manifest,
      });
    },
    { discard: true },
  );

  if (manifest.changed) {
    yield* writeShadowManifest(effectiveHomePath, manifest.entries).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Codex shadow home mirror record could not be written.", { error }),
      ),
    );
  }

  yield* ensureShadowAuthIsPrivate({
    fileSystem,
    sharedHomePath: layout.sharedHomePath,
    effectiveHomePath,
  });
});

export function codexContinuationIdentity(layout: CodexHomeLayout) {
  return {
    driverKind: ProviderDriverKind.make("codex"),
    continuationKey: layout.continuationKey,
  };
}

function parsePositiveTomlIntegerLiteral(rawValue: string): number | undefined {
  const withoutComment = rawValue.replace(/\s*#.*$/u, "").trim();
  if (!/^\d(?:_?\d)*$/u.test(withoutComment)) return undefined;
  const parsed = Number(withoutComment.replaceAll("_", ""));
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function parseCodexAutoCompactTokenLimitFromToml(source: string): number | undefined {
  const tokens =
    /"""(?:\\[\s\S]|"(?!"")|[^"\\])*?"""|"([^"\\\n]|\\.)*"|'''[\s\S]*?'''|'[^'\n]*'|#[^\n]*|[[\]{}\n]/gu;
  let depth = 0;
  let start = 0;
  let topLevel = true;
  let resolved: number | undefined;
  function inspectStatement(end: number) {
    const raw = source.slice(start, end);
    start = end;
    const line = raw.trimStart();
    if (line.startsWith("[")) {
      topLevel = false;
      return;
    }
    if (!topLevel) return;
    const match =
      /^(?:"model_auto_compact_token_limit"|'model_auto_compact_token_limit'|model_auto_compact_token_limit)\s*=\s*(.+)$/u.exec(
        line.trim(),
      );
    if (!match?.[1]) return;
    const parsed = parsePositiveTomlIntegerLiteral(match[1]);
    if (parsed !== undefined) resolved = parsed;
  }
  for (const token of source.matchAll(tokens)) {
    if (token[0] === "[" || token[0] === "{") depth++;
    else if (token[0] === "]" || token[0] === "}") depth--;
    else if (token[0] === "\n" && depth === 0) inspectStatement(token.index + 1);
  }
  inspectStatement(source.length);
  return resolved;
}

export function parseCodexAutoCompactTokenLimitFromLaunchArgs(
  launchArgs: string,
): number | undefined {
  const tokens = tokenizeCliArgs(launchArgs);
  let resolved: number | undefined;
  const parseOverride = (assignment: string) => {
    const match = /^model_auto_compact_token_limit\s*=\s*(.+)$/u.exec(assignment.trim());
    if (!match?.[1]) return;
    const unquoted = match[1].trim().replace(/^["']|["']$/gu, "");
    const parsed = parsePositiveTomlIntegerLiteral(unquoted);
    if (parsed !== undefined) resolved = parsed;
  };
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (token === "-c" || token === "--config") {
      const next = tokens[index + 1];
      if (next !== undefined) {
        parseOverride(next);
        index++;
      }
    } else if (token.startsWith("-c=")) {
      parseOverride(token.slice(3));
    } else if (token.startsWith("--config=")) {
      parseOverride(token.slice(9));
    }
  }
  return resolved;
}
