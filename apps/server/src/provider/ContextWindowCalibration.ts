import {
  type AutoCompactThresholdSource,
  type CompactionTrigger,
  PositiveInt,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@coop-code/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

export const CONTEXT_WINDOW_CALIBRATION_CACHE_FILE = "contextWindowCalibration.json";
const MAX_CALIBRATION_SAMPLES = 5;
const MIN_AUTO_COMPACT_SAMPLE_TOKENS = 32_000;
const MIN_AUTO_COMPACT_WINDOW_RATIO = 0.2;
const SELF_HEALING_HEADROOM_FACTOR = 1.05;
const MAX_RECORDED_COMPACTION_IDS = 512;

const CalibrationEntrySchema = Schema.Struct({
  driver: ProviderDriverKind,
  instanceId: ProviderInstanceId,
  modelId: Schema.String,
  samples: Schema.Array(PositiveInt),
  updatedAt: Schema.String,
});
type CalibrationEntry = typeof CalibrationEntrySchema.Type;

const CalibrationCacheFileSchema = Schema.Struct({
  version: Schema.Literal(1),
  entries: Schema.Array(CalibrationEntrySchema),
});

const CalibrationCacheFileJson = Schema.fromJsonString(CalibrationCacheFileSchema);
const decodeCalibrationCacheFile = Schema.decodeUnknownOption(CalibrationCacheFileJson);
const encodeCalibrationCacheFile = Schema.encodeEffect(CalibrationCacheFileJson);

export interface CustomModelContextOverride {
  readonly maxContextTokens?: number | null | undefined;
  readonly autoCompactThreshold?: number | null | undefined;
}

export interface RecordAutoCompactionInput {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly modelId: string;
  readonly beforeTokenCount: number;
  readonly maxTokens?: number | null | undefined;
  readonly trigger?: CompactionTrigger | undefined;
  readonly compactionItemId?: string | undefined;
}

export interface ObserveUsageWithoutCompactionInput {
  readonly projectionScope?: string;
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly modelId: string;
  readonly usedTokens: number;
}

export interface ResolveEffectiveContextBudgetInput {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly modelId: string;
  readonly reportedMaxTokens?: number | null | undefined;
  readonly reportedThreshold?: number | null | undefined;
  readonly reportedSource?: AutoCompactThresholdSource | null | undefined;
  readonly customModelOverride?: CustomModelContextOverride | null | undefined;
}

export interface ResolvedEffectiveContextBudget {
  readonly maxTokens: number | null;
  readonly autoCompactThreshold: number | undefined;
  readonly autoCompactThresholdSource: AutoCompactThresholdSource | undefined;
}

function calibrationCacheKey(
  driver: ProviderDriverKind,
  instanceId: ProviderInstanceId,
  modelId: string,
): string | null {
  const rawNormalizedModelId = modelId.trim();
  if (rawNormalizedModelId.length === 0) return null;
  return `${driver}\u0000${instanceId}\u0000${rawNormalizedModelId}`;
}

function computeObservedThresholdMedian(samples: ReadonlyArray<number>): number | undefined {
  if (samples.length === 0) return undefined;
  const sorted = [...samples].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
}

function toPositiveInt(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function isValidAutoCompactionSample(
  beforeTokenCount: number,
  maxTokens?: number | null | undefined,
): boolean {
  const sample = toPositiveInt(beforeTokenCount);
  if (sample === undefined) return false;
  const safeMax = toPositiveInt(maxTokens) ?? 0;
  const minValid = Math.max(
    MIN_AUTO_COMPACT_SAMPLE_TOKENS,
    Math.floor(safeMax * MIN_AUTO_COMPACT_WINDOW_RATIO),
  );
  return sample >= minValid && (safeMax <= 0 || sample <= safeMax);
}

export class ContextWindowCalibrationStore extends Context.Service<
  ContextWindowCalibrationStore,
  {
    readonly recordAutoCompaction: (input: RecordAutoCompactionInput) => Effect.Effect<void>;
    readonly observeUsageWithoutCompaction: (
      input: ObserveUsageWithoutCompactionInput,
    ) => Effect.Effect<void>;
    readonly resolveEffectiveContextBudget: (
      input: ResolveEffectiveContextBudgetInput,
    ) => Effect.Effect<ResolvedEffectiveContextBudget>;
  }
>()("@coop-code/server/provider/ContextWindowCalibration/ContextWindowCalibrationStore") {}

interface PersistenceBacking {
  readonly cacheDir: string;
  readonly filePath: string;
  readonly fs: FileSystem.FileSystem;
}

const makeWithBacking = Effect.fn("ContextWindowCalibrationStore.make")(function* (
  backing: PersistenceBacking | null,
) {
  const persistLock = yield* Semaphore.make(1);
  const entries = new Map<string, CalibrationEntry>();
  const pendingOvershoots = new Map<string, ObserveUsageWithoutCompactionInput>();
  const recordedCompactionIds = new Set<string>();
  let writeSeq = 0;

  if (backing !== null) {
    const loaded = yield* backing.fs.readFileString(backing.filePath).pipe(
      Effect.map((raw) => Option.getOrUndefined(decodeCalibrationCacheFile(raw))),
      Effect.orElseSucceed(() => undefined),
    );
    for (const entry of loaded?.entries ?? []) {
      const key = calibrationCacheKey(entry.driver, entry.instanceId, entry.modelId);
      if (key === null || entry.samples.length === 0) continue;
      entries.set(key, {
        ...entry,
        modelId: entry.modelId.trim(),
        samples: entry.samples.slice(-MAX_CALIBRATION_SAMPLES),
      });
    }
  }

  const persistSnapshot = Effect.fn("ContextWindowCalibrationStore.persistSnapshot")(function* () {
    if (backing === null) return;
    const payload = yield* encodeCalibrationCacheFile({
      version: 1,
      entries: [...entries.values()],
    }).pipe(Effect.orDie);
    writeSeq += 1;
    const tmpPath = `${backing.filePath}.${process.pid}.${writeSeq}.tmp`;
    yield* backing.fs.makeDirectory(backing.cacheDir, { recursive: true });
    yield* backing.fs.writeFileString(tmpPath, payload);
    yield* backing.fs
      .rename(tmpPath, backing.filePath)
      .pipe(
        Effect.catch(() =>
          backing.fs
            .remove(tmpPath, { force: true })
            .pipe(
              Effect.ignore,
              Effect.andThen(backing.fs.writeFileString(backing.filePath, payload)),
            ),
        ),
      );
  });

  const flushToDisk = () =>
    backing === null
      ? Effect.void
      : persistLock
          .withPermits(1)(persistSnapshot())
          .pipe(
            Effect.uninterruptible,
            Effect.catch((cause) =>
              Effect.logDebug("Context window calibration cache write skipped", { cause }),
            ),
          );

  const recordAutoCompaction = Effect.fn("ContextWindowCalibrationStore.recordAutoCompaction")(
    function* (input: RecordAutoCompactionInput) {
      if (input.trigger !== undefined && input.trigger !== "auto") return;
      const key = calibrationCacheKey(input.driver, input.instanceId, input.modelId);
      if (key === null) return;
      pendingOvershoots.delete(key);
      if (!isValidAutoCompactionSample(input.beforeTokenCount, input.maxTokens)) return;
      if (input.compactionItemId !== undefined) {
        if (recordedCompactionIds.has(input.compactionItemId)) return;
        if (recordedCompactionIds.size >= MAX_RECORDED_COMPACTION_IDS) {
          const oldest = recordedCompactionIds.values().next().value;
          if (oldest !== undefined) recordedCompactionIds.delete(oldest);
        }
        recordedCompactionIds.add(input.compactionItemId);
      }
      const sample = Math.floor(input.beforeTokenCount);
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const existing = entries.get(key);
      const nextSamples = [...(existing?.samples ?? []), sample].slice(-MAX_CALIBRATION_SAMPLES);
      entries.set(key, {
        driver: input.driver,
        instanceId: input.instanceId,
        modelId: input.modelId.trim(),
        samples: nextSamples,
        updatedAt: nowIso,
      });
      yield* flushToDisk();
    },
  );

  const observeUsageWithoutCompaction = Effect.fn(
    "ContextWindowCalibrationStore.observeUsageWithoutCompaction",
  )(function* (input: ObserveUsageWithoutCompactionInput) {
    const key = calibrationCacheKey(input.driver, input.instanceId, input.modelId);
    if (key === null || !Number.isFinite(input.usedTokens) || input.usedTokens < 0) return;
    const existing = entries.get(key);
    if (existing === undefined) return;
    const observed = computeObservedThresholdMedian(existing.samples);
    if (observed === undefined || input.usedTokens <= observed * SELF_HEALING_HEADROOM_FACTOR) {
      pendingOvershoots.delete(key);
      return;
    }
    // Thread and turn updates can carry the same usage snapshot.
    const previous = pendingOvershoots.get(key);
    if (
      previous?.usedTokens === input.usedTokens &&
      input.projectionScope !== undefined &&
      previous.projectionScope === input.projectionScope
    )
      return;
    if (previous === undefined) {
      pendingOvershoots.set(key, input);
      return;
    }
    pendingOvershoots.delete(key);
    entries.delete(key);
    yield* flushToDisk();
  });

  const resolveEffectiveContextBudget = Effect.fn(
    "ContextWindowCalibrationStore.resolveEffectiveContextBudget",
  )((input: ResolveEffectiveContextBudgetInput) =>
    Effect.sync(() => {
      const overrideMax = toPositiveInt(input.customModelOverride?.maxContextTokens);
      const protocolMax = toPositiveInt(input.reportedMaxTokens);
      const maxTokens = overrideMax ?? protocolMax ?? null;
      const withinMax = (threshold: number) => maxTokens === null || threshold < maxTokens;

      const overrideThreshold = toPositiveInt(input.customModelOverride?.autoCompactThreshold);
      if (overrideThreshold !== undefined && withinMax(overrideThreshold)) {
        return {
          maxTokens,
          autoCompactThreshold: overrideThreshold,
          autoCompactThresholdSource: "override" as const,
        };
      }

      const reportedThreshold = toPositiveInt(input.reportedThreshold);
      if (
        input.reportedSource !== "observed" &&
        reportedThreshold !== undefined &&
        withinMax(reportedThreshold)
      ) {
        return {
          maxTokens,
          autoCompactThreshold: reportedThreshold,
          autoCompactThresholdSource: input.reportedSource ?? ("protocol" as const),
        };
      }

      const key = calibrationCacheKey(input.driver, input.instanceId, input.modelId);
      const observed =
        key === null ? undefined : computeObservedThresholdMedian(entries.get(key)?.samples ?? []);
      if (
        observed !== undefined &&
        isValidAutoCompactionSample(observed, maxTokens) &&
        withinMax(observed)
      ) {
        return {
          maxTokens,
          autoCompactThreshold: observed,
          autoCompactThresholdSource: "observed" as const,
        };
      }

      return {
        maxTokens,
        autoCompactThreshold: undefined,
        autoCompactThresholdSource: undefined,
      };
    }),
  );

  return ContextWindowCalibrationStore.of({
    recordAutoCompaction,
    observeUsageWithoutCompaction,
    resolveEffectiveContextBudget,
  });
});

export const makeMemory = makeWithBacking(null);

export const make = Effect.gen(function* () {
  const configOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fsOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOpt = yield* Effect.serviceOption(Path.Path);
  if (Option.isNone(configOpt) || Option.isNone(fsOpt) || Option.isNone(pathOpt)) {
    return yield* makeWithBacking(null);
  }
  const cacheDir = configOpt.value.providerStatusCacheDir;
  const filePath = pathOpt.value.join(cacheDir, CONTEXT_WINDOW_CALIBRATION_CACHE_FILE);
  return yield* makeWithBacking({ cacheDir, filePath, fs: fsOpt.value });
});

export const layerMemory = Layer.effect(ContextWindowCalibrationStore, makeMemory);
export const layer = Layer.effect(ContextWindowCalibrationStore, make);
