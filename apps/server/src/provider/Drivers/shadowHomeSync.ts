// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";

import * as HostProcess from "@coop-code/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

export const SHADOW_MANIFEST_FILE = ".coop-shadow-manifest.json";

const TRANSIENT_EXACT_NAMES = new Set(["lock", ".claude.json.lock", ".ds_store", "thumbs.db"]);
const TRANSIENT_SUFFIXES = [
  ".sqlite-shm",
  ".sqlite-wal",
  ".sqlite-journal",
  ".sqlite3-shm",
  ".sqlite3-wal",
  ".sqlite3-journal",
  ".db-shm",
  ".db-wal",
  ".db-journal",
  ".sqlite.lock",
  ".pid",
  ".sock",
];
const DATABASE_SIDECAR_SUFFIXES = ["-shm", "-wal", "-journal"];

export function isShadowTransientEntry(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    TRANSIENT_EXACT_NAMES.has(lower) ||
    TRANSIENT_SUFFIXES.some((suffix) => lower.endsWith(suffix)) ||
    /^.+\.tmp$/i.test(name) ||
    /^.+\.tmp\..+$/i.test(name)
  );
}

export function isShadowLocalDatabaseEntry(name: string): boolean {
  return /\.(sqlite|sqlite3|db)$/i.test(name) && !isShadowTransientEntry(name);
}

/** Entries a shadow home owns itself and never links to the shared home. */
export function isShadowUnlinkableEntry(name: string): boolean {
  return (
    name === SHADOW_MANIFEST_FILE ||
    isShadowTransientEntry(name) ||
    isShadowLocalDatabaseEntry(name)
  );
}

export interface ShadowFileStamp {
  readonly mtimeMs: number;
  readonly size: number;
}

export type ShadowLinkKind = "directory" | "file";

export type ShadowLinkResult =
  | { readonly _tag: "Linked" }
  | { readonly _tag: "Mirrored"; readonly stamp: ShadowFileStamp };

export type ShadowMirrorRefresh =
  | { readonly _tag: "SourceMissing" }
  | { readonly _tag: "Unchanged" }
  | { readonly _tag: "Updated"; readonly stamp: ShadowFileStamp };

const ShadowManifestJson = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    entries: Schema.Record(
      Schema.String,
      Schema.Struct({ mtimeMs: Schema.Number, size: Schema.Number }),
    ),
  }),
);
const decodeShadowManifest = Schema.decodeUnknownOption(ShadowManifestJson);
const encodeShadowManifest = Schema.encodeSync(ShadowManifestJson);

function errorCode(error: PlatformError.PlatformError): unknown {
  const cause = "cause" in error.reason ? error.reason.cause : undefined;
  return typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
}

function isShadowPermissionError(error: PlatformError.PlatformError): boolean {
  const code = errorCode(error);
  return error.reason._tag === "PermissionDenied" || code === "EPERM" || code === "EACCES";
}

function nodeErrorTag(cause: unknown): PlatformError.SystemErrorTag {
  const code =
    typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
  if (code === "EPERM" || code === "EACCES") return "PermissionDenied";
  if (code === "ENOENT") return "NotFound";
  if (code === "EEXIST") return "AlreadyExists";
  if (code === "EBUSY") return "Busy";
  return "Unknown";
}

export const readShadowManifest = Effect.fn("ShadowHomeSync.readManifest")(function* (
  shadowHomePath: string,
): Effect.fn.Return<Record<string, ShadowFileStamp>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fileSystem
    .readFileString(path.join(shadowHomePath, SHADOW_MANIFEST_FILE))
    .pipe(Effect.orElseSucceed((): string | undefined => undefined));
  const manifest = decodeShadowManifest(text);
  return Option.isSome(manifest) ? { ...manifest.value.entries } : {};
});

export const writeShadowManifest = Effect.fn("ShadowHomeSync.writeManifest")(function* (
  shadowHomePath: string,
  entries: Readonly<Record<string, ShadowFileStamp>>,
): Effect.fn.Return<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifestPath = path.join(shadowHomePath, SHADOW_MANIFEST_FILE);
  const temporaryPath = `${manifestPath}.coop-tmp`;
  yield* fileSystem.writeFileString(
    temporaryPath,
    encodeShadowManifest({ version: 1, entries: { ...entries } }),
  );
  yield* fileSystem.rename(temporaryPath, manifestPath);
});

const statShadowSource = Effect.fn("ShadowHomeSync.statSource")(function* (
  source: string,
): Effect.fn.Return<ShadowFileStamp, PlatformError.PlatformError, FileSystem.FileSystem> {
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* fileSystem.stat(source);
  return {
    mtimeMs: Option.match(info.mtime, { onNone: () => 0, onSome: (date) => date.getTime() }),
    size: Number(info.size),
  };
});

/** Follows links; an unreadable target falls back to the caller's expectation. */
export const resolveShadowLinkKind = Effect.fn("ShadowHomeSync.resolveLinkKind")(function* (
  target: string,
  fallback: ShadowLinkKind,
): Effect.fn.Return<ShadowLinkKind, never, FileSystem.FileSystem> {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.stat(target).pipe(
    Effect.map((info): ShadowLinkKind => (info.type === "Directory" ? "directory" : "file")),
    Effect.orElseSucceed(() => fallback),
  );
});

const mirrorShadowFile = Effect.fn("ShadowHomeSync.mirrorFile")(function* (
  source: string,
  link: string,
): Effect.fn.Return<ShadowFileStamp, PlatformError.PlatformError, FileSystem.FileSystem> {
  const fileSystem = yield* FileSystem.FileSystem;
  const stamp = yield* statShadowSource(source);
  const temporaryPath = `${link}.coop-tmp`;
  yield* fileSystem.copyFile(source, temporaryPath).pipe(
    Effect.andThen(fileSystem.rename(temporaryPath, link)),
    Effect.tapError(() => Effect.ignore(fileSystem.remove(temporaryPath))),
  );
  return stamp;
});

const createJunction = (target: string, link: string) =>
  Effect.tryPromise({
    try: () => NodeFSP.symlink(target, link, "junction"),
    catch: (cause) =>
      PlatformError.systemError({
        _tag: nodeErrorTag(cause),
        module: "FileSystem",
        method: "symlink",
        pathOrDescriptor: link,
        cause,
      }),
  });

/** Directories become junctions on Windows; files fall back to a copy when symlinks need elevation. */
export const createShadowLink = Effect.fn("ShadowHomeSync.createLink")(function* (input: {
  readonly target: string;
  readonly link: string;
  readonly kind: ShadowLinkKind;
}): Effect.fn.Return<ShadowLinkResult, PlatformError.PlatformError, FileSystem.FileSystem> {
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  if (input.kind === "directory") {
    yield* platform === "win32"
      ? createJunction(input.target, input.link)
      : fileSystem.symlink(input.target, input.link);
    return { _tag: "Linked" } as const;
  }
  return yield* fileSystem.symlink(input.target, input.link).pipe(
    Effect.as<ShadowLinkResult>({ _tag: "Linked" }),
    Effect.catchIf(isShadowPermissionError, () =>
      mirrorShadowFile(input.target, input.link).pipe(
        Effect.map((stamp): ShadowLinkResult => ({ _tag: "Mirrored", stamp })),
      ),
    ),
  );
});

/** A missing source deletes the mirror; a changed source is copied again. */
export const refreshShadowMirror = Effect.fn("ShadowHomeSync.refreshMirror")(function* (input: {
  readonly source: string;
  readonly link: string;
  readonly recorded: ShadowFileStamp;
}): Effect.fn.Return<ShadowMirrorRefresh, PlatformError.PlatformError, FileSystem.FileSystem> {
  const fileSystem = yield* FileSystem.FileSystem;
  const current = yield* statShadowSource(input.source).pipe(
    Effect.asSome,
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
  );
  if (Option.isNone(current)) {
    yield* fileSystem.remove(input.link);
    return { _tag: "SourceMissing" } as const;
  }
  if (
    current.value.mtimeMs === input.recorded.mtimeMs &&
    current.value.size === input.recorded.size
  ) {
    return { _tag: "Unchanged" } as const;
  }
  const stamp = yield* mirrorShadowFile(input.source, input.link);
  return { _tag: "Updated", stamp } as const;
});

const isSymlink = (fileSystem: FileSystem.FileSystem, entryPath: string) =>
  fileSystem.readLink(entryPath).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

/**
 * Older shadow homes linked SQLite files and their sidecars to the shared home, so two
 * accounts wrote one database. Unlink them and seed a private copy. Never fails.
 */
export const healShadowLocalEntries = Effect.fn("ShadowHomeSync.healLocalEntries")(
  function* (input: {
    readonly sharedHomePath: string;
    readonly shadowHomePath: string;
  }): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const names = yield* fileSystem.readDirectory(input.shadowHomePath).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Shadow home could not be read for local entry repair.", {
          path: input.shadowHomePath,
          error,
        }).pipe(Effect.as<ReadonlyArray<string>>([])),
      ),
    );
    const step = (
      description: string,
      entryPath: string,
      effect: Effect.Effect<void, PlatformError.PlatformError>,
    ) =>
      effect.pipe(
        Effect.catch((error) =>
          Effect.logWarning(description, { path: entryPath, error }).pipe(Effect.as(undefined)),
        ),
      );

    for (const name of names) {
      if (!isShadowUnlinkableEntry(name)) continue;
      const entryPath = path.join(input.shadowHomePath, name);
      if (!(yield* isSymlink(fileSystem, entryPath))) continue;
      if (!isShadowLocalDatabaseEntry(name)) {
        yield* step(
          "Shadow home transient link could not be removed.",
          entryPath,
          fileSystem.remove(entryPath),
        );
        continue;
      }
      yield* step(
        "Shadow home database link could not be replaced with a private copy.",
        entryPath,
        Effect.gen(function* () {
          yield* fileSystem.remove(entryPath);
          for (const suffix of DATABASE_SIDECAR_SUFFIXES) {
            yield* fileSystem
              .remove(`${entryPath}${suffix}`)
              .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.void));
          }
          const source = path.join(input.sharedHomePath, name);
          if (yield* fileSystem.exists(source)) {
            yield* fileSystem.copyFile(source, entryPath);
          }
        }),
      );
    }
  },
);
