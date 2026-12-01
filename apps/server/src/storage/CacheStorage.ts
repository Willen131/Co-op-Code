import {
  CacheStorageError,
  type CacheStorageId,
  type CacheStorageItem,
} from "@coop-code/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import { PULL_REQUEST_CACHE_ENTRY_FILE } from "../pullRequest/PullRequestReadCache.ts";
import { USAGE_RATES_CACHE_FILE } from "../usage/usagePricing.ts";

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
  const { baseDir, stateDir, providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
  const targets = {
    modelPrices: { directory: stateDir, matches: (name) => name === USAGE_RATES_CACHE_FILE },
    pullRequests: {
      directory: path.join(providerStatusCacheDir, "pull-requests"),
      matches: (name) => PULL_REQUEST_CACHE_ENTRY_FILE.test(name),
    },
    registryIndex: {
      directory: path.join(providerStatusCacheDir, "acp-registry"),
      matches: (name) => name === "registry.json",
    },
    appIcons: {
      directory: path.join(providerStatusCacheDir, "native-app-icons"),
      matches: (name) => /^[0-9a-f]{64}-\d+\.png$/.test(name),
    },
  } satisfies Record<CacheStorageId, { directory: string; matches: (name: string) => boolean }>;

  const files = Effect.fn("CacheStorage.files")(
    function* (id: CacheStorageId) {
      const target = targets[id];
      const base = yield* fs.realPath(baseDir);
      const directory = yield* fs.realPath(target.directory);
      const expected = path.resolve(base, path.relative(baseDir, target.directory));
      if (path.relative(expected, directory) !== "") return yield* new CacheStorageError();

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
      const entries = yield* files(id).pipe(Effect.mapError(() => new CacheStorageError()));
      const [, failures] = yield* Effect.partition(entries ?? [], ({ file }) =>
        fs.remove(file, { force: true }),
      );
      if (failures.length > 0) return yield* new CacheStorageError();
      return yield* measure(id);
    }),
  });
});

export const layer = Layer.effect(CacheStorage, make);
