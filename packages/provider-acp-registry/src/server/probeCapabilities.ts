import type { AcpRegistryProbeModel, ProviderOptionDescriptor } from "@coop-code/contracts";
import type * as AcpSessionRuntime from "@coop-code/provider-acp/server/AcpSessionRuntime";
import {
  findModelConfigOption,
  type AcpSessionModeState,
} from "@coop-code/provider-acp/server/runtimeModel";
import { acpProviderOptionDescriptors } from "@coop-code/provider-acp/server/sessionConfig";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import type * as EffectAcpSchema from "effect-acp/compat";

import type { AcpRegistrySettings } from "../settings.ts";
import {
  type CachedModelCapabilitiesEntry,
  modelCapabilitiesCacheKey,
  readModelCapabilitiesCache,
  resolveAcpCapabilitiesCacheIdentity,
  upsertModelCapabilitiesEntries,
} from "./modelCapabilitiesCache.ts";

const MODEL_CAPABILITY_PROBE_BUDGET_MS = 4_000;
const MAX_UNCACHED_MODELS_PER_PROBE = 8;
const CONFIG_OPTION_UPDATE_WAIT_MS = 200;

function resolveModelProbeBudgetMs(environment: NodeJS.ProcessEnv): number {
  const raw = environment.COOP_CODE_ACP_REGISTRY_MODEL_PROBE_BUDGET_MS;
  if (raw === undefined || raw.trim().length === 0) return MODEL_CAPABILITY_PROBE_BUDGET_MS;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 60_000
    ? parsed
    : MODEL_CAPABILITY_PROBE_BUDGET_MS;
}

export interface EnrichProbedModelsInput {
  readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly settings: AcpRegistrySettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly resolvedAgent?: { readonly id: string; readonly version: string } | undefined;
  readonly agentVersion?: string | null | undefined;
  readonly cacheDir?: string | undefined;
  readonly initialConfigOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  readonly initialModeState: AcpSessionModeState | undefined;
  readonly models: ReadonlyArray<AcpRegistryProbeModel>;
  readonly currentModelId: string | null;
  readonly defaultDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly configOptionsRef: Ref.Ref<
    ReadonlyArray<EffectAcpSchema.SessionConfigOption> | undefined
  >;
  readonly nextConfigUpdateRef: Ref.Ref<
    Option.Option<Deferred.Deferred<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>>
  >;
}

export const enrichProbedModelsInSession = Effect.fn("AcpRegistryProbe.enrichProbedModels")(
  function* (input: EnrichProbedModelsInput) {
    const fileSystemOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
    const pathOpt = yield* Effect.serviceOption(Path.Path);
    const canUseCache =
      input.cacheDir !== undefined && Option.isSome(fileSystemOpt) && Option.isSome(pathOpt);
    const cacheIdentity = resolveAcpCapabilitiesCacheIdentity({
      settings: input.settings,
      resolvedAgent: input.resolvedAgent,
      agentVersion: input.agentVersion,
    });
    const provideFs = <A, E>(
      effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
    ): Effect.Effect<A, E> =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystemOpt.pipe(Option.getOrThrow)),
        Effect.provideService(Path.Path, pathOpt.pipe(Option.getOrThrow)),
      );
    const cachedEntries: Readonly<Record<string, CachedModelCapabilitiesEntry>> = canUseCache
      ? yield* provideFs(readModelCapabilitiesCache(input.cacheDir!)).pipe(
          Effect.orElseSucceed((): Readonly<Record<string, CachedModelCapabilitiesEntry>> => ({})),
        )
      : {};
    const persistModel = (
      modelId: string,
      optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>,
    ) =>
      !canUseCache
        ? Effect.void
        : DateTime.now.pipe(
            Effect.flatMap((now) =>
              provideFs(
                upsertModelCapabilitiesEntries(input.cacheDir!, [
                  {
                    key: modelCapabilitiesCacheKey({ ...cacheIdentity, modelId }),
                    optionDescriptors,
                    updatedAt: DateTime.formatIso(now),
                  },
                ]),
              ),
            ),
            Effect.ignore,
          );

    const models: Array<AcpRegistryProbeModel> = [];
    const uncachedIndices: Array<number> = [];
    for (const model of input.models) {
      if (model.id === input.currentModelId) {
        models.push({
          ...model,
          optionDescriptors: input.defaultDescriptors,
          capabilitiesProbed: true,
        });
        yield* persistModel(model.id, input.defaultDescriptors);
        continue;
      }
      if (model.reasoningEffort !== undefined) {
        models.push({ ...model, capabilitiesProbed: true });
        continue;
      }
      const cached =
        cachedEntries[modelCapabilitiesCacheKey({ ...cacheIdentity, modelId: model.id })];
      if (cached !== undefined) {
        models.push({
          ...model,
          optionDescriptors: cached.optionDescriptors,
          capabilitiesProbed: true,
        });
        continue;
      }
      uncachedIndices.push(models.length);
      models.push({ ...model, capabilitiesProbed: false });
    }
    if (uncachedIndices.length === 0) return models;

    const budgetMs = resolveModelProbeBudgetMs(input.environment);
    const budgetDeadlineMs = (yield* Clock.currentTimeMillis) + budgetMs;
    const modelOption = findModelConfigOption(input.initialConfigOptions);
    let probedCount = 0;

    for (const index of uncachedIndices) {
      if (probedCount >= MAX_UNCACHED_MODELS_PER_PROBE) break;
      const remainingMs = budgetDeadlineMs - (yield* Clock.currentTimeMillis);
      if (remainingMs <= 0) break;
      const model = models[index]!;
      const updateSignal =
        yield* Deferred.make<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>();
      yield* Ref.set(input.nextConfigUpdateRef, Option.some(updateSignal));
      const switchEffect =
        modelOption !== undefined
          ? input.runtime
              .setConfigOption(modelOption.id, model.id, {
                allowUnlistedValue: true,
                resendCurrentValue: true,
              })
              .pipe(Effect.map((response) => response.configOptions))
          : input.runtime
              .setSessionModel(model.id)
              .pipe(Effect.map((response) => response.configOptions ?? undefined));
      const switched = yield* Effect.result(switchEffect).pipe(
        Effect.timeoutOption(Duration.millis(remainingMs)),
      );
      if (Option.isNone(switched)) break;
      if (Result.isFailure(switched.value)) {
        const error = switched.value.failure;
        if (
          (error._tag === "AcpRequestError" && error.code === -32601) ||
          error._tag === "AcpTransportError" ||
          error._tag === "AcpProcessExitedError"
        ) {
          break;
        }
        probedCount += 1;
        continue;
      }
      const rpcOptions = switched.value.success;
      const remainingAfterRpc = budgetDeadlineMs - (yield* Clock.currentTimeMillis);
      let latestOptions = rpcOptions;
      if (yield* Deferred.isDone(updateSignal)) {
        latestOptions = yield* Deferred.await(updateSignal);
      } else if (
        (latestOptions === undefined || latestOptions.length === 0) &&
        remainingAfterRpc > 0
      ) {
        const waitMs = Math.min(CONFIG_OPTION_UPDATE_WAIT_MS, remainingAfterRpc);
        const notified = yield* Deferred.await(updateSignal).pipe(
          Effect.timeoutOption(Duration.millis(waitMs)),
        );
        if (Option.isSome(notified)) {
          latestOptions = notified.value;
        }
      }
      const resolvedOptions =
        latestOptions ??
        (yield* Ref.get(input.configOptionsRef)) ??
        (yield* input.runtime.getConfigOptions);
      const modeState = (yield* input.runtime.getModeState) ?? input.initialModeState;
      const descriptors = acpProviderOptionDescriptors({
        configOptions: resolvedOptions,
        modeState,
      });
      models[index] = { ...model, optionDescriptors: descriptors, capabilitiesProbed: true };
      probedCount += 1;
      yield* persistModel(model.id, descriptors);
    }
    yield* Ref.set(input.nextConfigUpdateRef, Option.none());
    return models;
  },
);
