import {
  ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  ServerProvider as ServerProviderSchema,
} from "@coop-code/contracts";
import { causeErrorTag } from "@coop-code/shared/observability";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { writeFileStringAtomically } from "@coop-code/shared/atomicWrite";

const decodeProviderStatusCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ServerProviderSchema),
);

const hasModelCapabilities = (model: ServerProvider["models"][number]): boolean =>
  (model.capabilities?.optionDescriptors?.length ?? 0) > 0;

const mergeProviderModels = (
  fallbackModels: ReadonlyArray<ServerProvider["models"][number]>,
  cachedModels: ReadonlyArray<ServerProvider["models"][number]>,
): ReadonlyArray<ServerProvider["models"][number]> => {
  const cachedBySlug = new Map(cachedModels.map((model) => [model.slug, model] as const));
  const fallbackSlugs = new Set(fallbackModels.map((model) => model.slug));
  const hydratedFallbackModels = fallbackModels.map((model) => {
    const cachedModel = cachedBySlug.get(model.slug);
    if (!cachedModel || model.capabilitiesProbed === true || hasModelCapabilities(model)) {
      return model;
    }
    if (model.capabilitiesProbed === false) {
      if (cachedModel.capabilitiesProbed === true || hasModelCapabilities(cachedModel)) {
        return {
          ...model,
          capabilities: cachedModel.capabilities,
          capabilitiesProbed: true,
        };
      }
      return model;
    }
    if (cachedModel.capabilitiesProbed === true) {
      return {
        ...model,
        capabilities: cachedModel.capabilities,
        capabilitiesProbed: true,
      };
    }
    if (hasModelCapabilities(cachedModel)) {
      return {
        ...model,
        capabilities: cachedModel.capabilities,
      };
    }
    return model;
  });
  // Settings already supply current custom models; cached rows could resurrect removed ones.
  return [
    ...hydratedFallbackModels,
    ...cachedModels.filter((model) => !model.isCustom && !fallbackSlugs.has(model.slug)),
  ];
};

const BUILT_IN_DRIVER_ORDER: ReadonlyArray<string> = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "opencode",
  "antigravity",
  "fx",
  "kiro",
];

const driverRank = (driver: string): number => {
  const index = BUILT_IN_DRIVER_ORDER.indexOf(driver);
  return index === -1 ? BUILT_IN_DRIVER_ORDER.length : index;
};

export const orderProviderSnapshots = (
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ServerProvider> =>
  [...providers].toSorted(
    (left, right) =>
      driverRank(left.driver) - driverRank(right.driver) ||
      left.driver.localeCompare(right.driver) ||
      (left.displayName ?? "").localeCompare(right.displayName ?? "") ||
      left.instanceId.localeCompare(right.instanceId),
  );

export const isCachedProviderCorrelated = (input: {
  readonly cachedProvider: ServerProvider;
  readonly fallbackProvider: ServerProvider;
}): boolean =>
  input.cachedProvider.instanceId === input.fallbackProvider.instanceId &&
  input.cachedProvider.driver === input.fallbackProvider.driver;

const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");
const DEFAULT_ANTIGRAVITY_AUTH_TYPE = "oauth-personal";

const effectiveCachedAuthType = (provider: ServerProvider): string | undefined =>
  provider.auth.type ??
  (provider.driver === ANTIGRAVITY_DRIVER ? DEFAULT_ANTIGRAVITY_AUTH_TYPE : undefined);

const hydrateWorkspaceSnapshots = (
  fallbackModels: ReadonlyArray<ServerProvider["models"][number]>,
  cachedSnapshots: NonNullable<ServerProvider["workspaceSnapshots"]>,
): NonNullable<ServerProvider["workspaceSnapshots"]> => {
  const fallbackCustomSlugs = new Set(
    fallbackModels.filter((model) => model.isCustom).map((model) => model.slug),
  );
  return cachedSnapshots.map((snapshot) => {
    if (!snapshot.models) {
      return snapshot;
    }
    const filteredModels = snapshot.models.filter(
      (model) => !model.isCustom || fallbackCustomSlugs.has(model.slug),
    );
    return filteredModels.length === snapshot.models.length
      ? snapshot
      : { ...snapshot, models: filteredModels, modelsPending: true };
  });
};

export const hydrateCachedProvider = (input: {
  readonly cachedProvider: ServerProvider;
  readonly fallbackProvider: ServerProvider;
}): ServerProvider => {
  if (!isCachedProviderCorrelated(input)) {
    return input.fallbackProvider;
  }

  const { cachedProvider, fallbackProvider } = input;
  const cachedAuthType = effectiveCachedAuthType(cachedProvider);
  if (
    !fallbackProvider.enabled ||
    cachedProvider.enabled !== fallbackProvider.enabled ||
    (fallbackProvider.auth.type !== undefined &&
      cachedAuthType !== undefined &&
      fallbackProvider.auth.type !== cachedAuthType)
  ) {
    return input.fallbackProvider;
  }

  const {
    message: _fallbackMessage,
    installState: _fallbackInstallState,
    ...fallbackWithoutMessage
  } = fallbackProvider;
  const persistedInstallState =
    cachedProvider.installState !== undefined && cachedProvider.installState.phase !== "installing"
      ? cachedProvider.installState
      : undefined;
  const hydratedProvider: ServerProvider = {
    ...fallbackWithoutMessage,
    models: mergeProviderModels(fallbackProvider.models, cachedProvider.models),
    installed: cachedProvider.installed,
    version: cachedProvider.version,
    status: cachedProvider.status,
    auth:
      cachedProvider.auth.type === undefined &&
      fallbackProvider.auth.type !== undefined &&
      cachedAuthType === fallbackProvider.auth.type
        ? { ...cachedProvider.auth, type: fallbackProvider.auth.type }
        : cachedProvider.auth,
    checkedAt: cachedProvider.checkedAt,
    slashCommands: cachedProvider.slashCommands,
    skills: cachedProvider.skills,
    ...(cachedProvider.supportedRuntimeModes?.length
      ? { supportedRuntimeModes: cachedProvider.supportedRuntimeModes }
      : {}),
    ...(cachedProvider.workspaceSnapshots !== undefined
      ? {
          workspaceSnapshots: hydrateWorkspaceSnapshots(
            fallbackProvider.models,
            cachedProvider.workspaceSnapshots,
          ),
        }
      : {}),
    ...(persistedInstallState === undefined ? {} : { installState: persistedInstallState }),
  };

  return cachedProvider.message
    ? { ...hydratedProvider, message: cachedProvider.message }
    : hydratedProvider;
};

/** Require matching instanceId and driver before hydration; filenames alone cannot authorize routing. */
export const resolveProviderStatusCachePath = Effect.fn("resolveProviderStatusCachePath")(
  function* (input: {
    readonly cacheDir: string;
    readonly instanceId: ProviderInstanceId;
  }): Effect.fn.Return<string, never, Path.Path> {
    const path = yield* Path.Path;
    return path.join(input.cacheDir, `${input.instanceId}.json`);
  },
);

export const readProviderStatusCache = Effect.fn("providerStatusCache.readProviderStatusCache")(
  function* (filePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return undefined;
    }

    const raw = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return undefined;
    }

    return yield* decodeProviderStatusCache(trimmed).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) =>
          Effect.logWarning("failed to parse provider status cache, ignoring", {
            path: filePath,
            errorTag: causeErrorTag(cause),
          }).pipe(Effect.as(undefined)),
        onSuccess: Effect.succeed,
      }),
    );
  },
);

export const writeProviderStatusCache = (input: {
  readonly filePath: string;
  readonly provider: ServerProvider;
}) => {
  const { updateState: _updateState, ...withoutUpdateState } = input.provider;
  const cacheableProvider =
    withoutUpdateState.installState?.phase === "installing"
      ? (({ installState: _installState, ...rest }) => rest)(withoutUpdateState)
      : withoutUpdateState;
  return writeFileStringAtomically({
    filePath: input.filePath,
    contents: `${JSON.stringify(
      cacheableProvider,
      (key, value) =>
        key === "observedAutoCompactThreshold" ||
        key === "observedAutoCompactSampleCount" ||
        key === "observedAutoCompactUpdatedAt"
          ? undefined
          : value,
      2,
    )}\n`,
  });
};
