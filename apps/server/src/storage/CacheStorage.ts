import {
  CacheStorageError,
  type CacheStorageId,
  type CacheStorageItem,
} from "@coop-code/contracts";
import * as HostProcess from "@coop-code/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as ServerConfig from "../config.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import { PULL_REQUEST_CACHE_ENTRY_FILE } from "../pullRequest/PullRequestReadCache.ts";
import { USAGE_RATES_CACHE_FILE } from "../usage/usagePricing.ts";

const isTransientRemovalError = ({ reason, cause }: PlatformError) => {
  if (reason._tag === "Busy" || reason._tag === "PermissionDenied") return true;
  if (typeof cause !== "object" || cause === null || !("code" in cause)) return false;
  const { code } = cause;
  return code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY" || code === "EACCES";
};

export class CacheStorage extends Context.Service<
  CacheStorage,
  {
    readonly list: Effect.Effect<readonly CacheStorageItem[]>;
    readonly clear: (id: CacheStorageId) => Effect.Effect<CacheStorageItem, CacheStorageError>;
  }
>()("@coop-code/server/storage/CacheStorage") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isWindows = yield* HostProcess.isWindows;
  const { baseDir, stateDir, providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
  const targets = {
    modelPrices: {
      directory: stateDir,
      matches: (name: string) => name === USAGE_RATES_CACHE_FILE,
      clearable: true,
      recursive: false,
    },
    pullRequests: {
      directory: path.join(providerStatusCacheDir, "pull-requests"),
      matches: (name: string) => PULL_REQUEST_CACHE_ENTRY_FILE.test(name),
      clearable: true,
      recursive: false,
    },
    registryIndex: {
      directory: path.join(providerStatusCacheDir, "acp-registry"),
      matches: (name: string) => name === "registry.json",
      clearable: true,
      recursive: false,
    },
    appIcons: {
      directory: path.join(providerStatusCacheDir, "native-app-icons"),
      matches: (name: string) => /^[0-9a-f]{64}-\d+\.png$/.test(name),
      clearable: true,
      recursive: false,
    },
    scratchSessions: {
      directory: scratchFolderRoot(baseDir, path),
      matches: () => true,
      clearable: false,
      recursive: true,
    },
  } satisfies Record<
    CacheStorageId,
    {
      directory: string;
      matches: (name: string) => boolean;
      clearable: boolean;
      recursive: boolean;
    }
  >;

  const measureRecursiveBytes = Effect.fn("CacheStorage.measureRecursiveBytes")(function* (
    rootDir: string,
  ) {
    let totalBytes = 0;
    const pending = [rootDir];
    while (pending.length > 0) {
      const current = pending.pop()!;
      const entries = yield* fs
        .readDirectoryEntries(current)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
      for (const entry of entries) {
        const entryPath = path.join(current, entry.name);
        const info = yield* fs
          .lstat(entryPath)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
        if (info === null || info.type === "SymbolicLink") continue;
        if (info.type === "Directory") {
          pending.push(entryPath);
        } else if (info.type === "File") {
          totalBytes += Number(info.size);
        }
      }
    }
    return totalBytes;
  });

  const files = Effect.fn("CacheStorage.files")(
    function* (id: CacheStorageId) {
      const target = targets[id];
      const base = yield* fs.realPath(baseDir);
      const directory = yield* fs.realPath(target.directory);
      const expected = path.resolve(base, path.relative(baseDir, target.directory));
      if (path.relative(expected, directory) !== "") return yield* new CacheStorageError();

      if (target.recursive) {
        const bytes = yield* measureRecursiveBytes(directory);
        return [{ file: directory, bytes }];
      }

      const entries = (yield* fs.readDirectoryEntries(directory)).filter(
        (entry) => entry.type === "File" && target.matches(entry.name),
      );
      return yield* Effect.forEach(
        entries,
        (entry) => {
          const file = path.join(directory, entry.name);
          return fs.lstat(file).pipe(
            Effect.map((info) =>
              info.type === "File" ? [{ file, bytes: Number(info.size) }] : [],
            ),
            Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])),
          );
        },
        { concurrency: 8 },
      ).pipe(Effect.map((records) => records.flat()));
    },
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
  );

  const measure = (id: CacheStorageId): Effect.Effect<CacheStorageItem> =>
    files(id).pipe(
      Effect.map((entries) => ({
        bytes: entries?.reduce((size, entry) => size + entry.bytes, 0) ?? 0,
        directoryAvailable: entries !== null,
      })),
      Effect.orElseSucceed(() => ({ bytes: null, directoryAvailable: false })),
      Effect.map((size) => ({ id, directory: targets[id].directory, ...size })),
    );

  return CacheStorage.of({
    list: Effect.forEach(Object.keys(targets) as CacheStorageId[], measure),
    clear: Effect.fn("CacheStorage.clear")(function* (id) {
      if (!targets[id].clearable) return yield* new CacheStorageError();
      const entries = yield* files(id).pipe(Effect.mapError(() => new CacheStorageError()));
      const [, failures] = yield* Effect.partition(entries ?? [], ({ file }) => {
        const remove = fs.remove(file, { force: true });
        if (!isWindows) return remove;
        return remove.pipe(
          Effect.retry({
            while: isTransientRemovalError,
            times: 3,
            schedule: Schedule.exponential("50 millis"),
          }),
        );
      });
      if (failures.length > 0) return yield* new CacheStorageError();
      return yield* measure(id);
    }),
  });
});

export const layer = Layer.effect(CacheStorage, make);
