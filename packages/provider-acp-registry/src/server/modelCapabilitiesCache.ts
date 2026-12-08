import { ProviderOptionDescriptor } from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { AcpRegistrySettings } from "../settings.ts";
import { removeWithWindowsRetry, renameWithWindowsRetry } from "./fsRetry.ts";

const MAX_CACHE_ENTRIES = 1_000;

export const CachedModelCapabilitiesEntry = Schema.Struct({
  optionDescriptors: Schema.Array(ProviderOptionDescriptor).check(Schema.isMaxLength(16)),
  capabilitiesProbed: Schema.Literal(true),
  updatedAt: Schema.String,
});
export type CachedModelCapabilitiesEntry = typeof CachedModelCapabilitiesEntry.Type;

const ModelCapabilitiesCacheFile = Schema.Struct({
  version: Schema.Literal(1),
  entries: Schema.Record(Schema.String, CachedModelCapabilitiesEntry),
});
type ModelCapabilitiesCacheFile = typeof ModelCapabilitiesCacheFile.Type;

const decodeCacheFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(ModelCapabilitiesCacheFile),
);
const encodeCacheFile = Schema.encodeSync(Schema.fromJsonString(ModelCapabilitiesCacheFile));

const cacheWritePermits = new Map<string, Semaphore.Semaphore>();
let nonceCounter = 0;

function writePermitFor(cachePath: string): Semaphore.Semaphore {
  let permit = cacheWritePermits.get(cachePath);
  if (permit === undefined) {
    permit = Semaphore.makeUnsafe(1);
    cacheWritePermits.set(cachePath, permit);
  }
  return permit;
}

function modelCapabilitiesCachePath(path: Path.Path, cacheDir: string): string {
  return path.join(cacheDir, "acp-registry", "model-capabilities.json");
}

export function modelCapabilitiesCacheKey(input: {
  readonly agentPackageOrId: string;
  readonly resolvedVersion: string;
  readonly modelId: string;
}): string {
  return `${input.agentPackageOrId}::${input.resolvedVersion}::${input.modelId}`;
}

export function resolveAcpCapabilitiesCacheIdentity(input: {
  readonly settings: Pick<AcpRegistrySettings, "source" | "agentId" | "commandPath">;
  readonly resolvedAgent?: { readonly id: string; readonly version: string } | undefined;
  readonly agentVersion?: string | null | undefined;
}): { readonly agentPackageOrId: string; readonly resolvedVersion: string } {
  const agentPackageOrId =
    input.settings.source === "local"
      ? `local:${input.settings.commandPath.trim()}`
      : (input.resolvedAgent?.id ?? input.settings.agentId.trim());
  const resolvedVersion =
    input.settings.source === "local"
      ? input.agentVersion?.trim() || "unknown"
      : (input.resolvedAgent?.version ?? (input.agentVersion?.trim() || "unknown"));
  return { agentPackageOrId, resolvedVersion };
}

export const readModelCapabilitiesCache = Effect.fn("AcpRegistryModelCapabilitiesCache.read")(
  function* (cacheDir: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = modelCapabilitiesCachePath(path, cacheDir);
    const raw = yield* fileSystem
      .readFileString(filePath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (raw === undefined) return {} as Readonly<Record<string, CachedModelCapabilitiesEntry>>;
    const decoded = decodeCacheFile(raw);
    return Option.isSome(decoded) ? decoded.value.entries : {};
  },
);

export interface ModelCapabilitiesCacheUpdate {
  readonly key: string;
  readonly optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly updatedAt: string;
}

export const upsertModelCapabilitiesEntries = Effect.fn("AcpRegistryModelCapabilitiesCache.upsert")(
  function* (cacheDir: string, updates: ReadonlyArray<ModelCapabilitiesCacheUpdate>) {
    if (updates.length === 0) return;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = modelCapabilitiesCachePath(path, cacheDir);
    yield* writePermitFor(filePath).withPermits(1)(
      Effect.gen(function* () {
        const existing = yield* readModelCapabilitiesCache(cacheDir);
        const merged: Record<string, CachedModelCapabilitiesEntry> = { ...existing };
        for (const update of updates) {
          merged[update.key] = {
            optionDescriptors: update.optionDescriptors.slice(0, 16),
            capabilitiesProbed: true,
            updatedAt: update.updatedAt,
          };
        }
        const entries = Object.entries(merged);
        const pruned =
          entries.length <= MAX_CACHE_ENTRIES
            ? merged
            : Object.fromEntries(
                entries
                  .toSorted(([, left], [, right]) => right.updatedAt.localeCompare(left.updatedAt))
                  .slice(0, MAX_CACHE_ENTRIES),
              );
        const directory = path.dirname(filePath);
        yield* fileSystem.makeDirectory(directory, { recursive: true });
        nonceCounter += 1;
        const temporaryPath = `${filePath}.${process.pid}.${nonceCounter}.tmp`;
        yield* Effect.gen(function* () {
          yield* fileSystem.writeFileString(
            temporaryPath,
            `${encodeCacheFile({ version: 1, entries: pruned })}\n`,
          );
          yield* renameWithWindowsRetry(fileSystem, temporaryPath, filePath);
        }).pipe(
          Effect.onError(() =>
            removeWithWindowsRetry(fileSystem, temporaryPath, { force: true }).pipe(Effect.ignore),
          ),
        );
      }),
    );
  },
);
