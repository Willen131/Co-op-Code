import {
  SubscriptionQuotaProviderIds,
  UsageApiProviderIds,
  UsageCredentialProviderIds,
  UsageMonitorError,
  isUsagePlanProvider,
  subscriptionQuotaEnabled,
  subscriptionQuotaProviderAdded,
  usageApiProviderAdded,
  type UsageCredentialProviderId,
  type UsageMonitorCredentialInput,
  type UsageMonitorTier,
  type UsageSnapshot,
  type UsageMonitorSettings,
} from "@coop-code/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { emptyUsageSnapshotData, type UsageReading } from "./OfficialUsageAdapters.ts";
import { UsageMonitorProviders } from "./UsageMonitorProviders.ts";

type ProviderId = UsageSnapshot["provider"];
type Snapshot = { readonly configKey: string; readonly snapshot: UsageSnapshot };

/** Keeps the last good reading for the same provider config when a refresh fails transiently. */
function keepLastGoodReading(
  previous: Snapshot | undefined,
  next: UsageSnapshot,
  configKey: string,
): UsageSnapshot {
  if (
    next.status === "unavailable" &&
    previous !== undefined &&
    previous.configKey === configKey &&
    previous.snapshot.status === "ok"
  ) {
    return previous.snapshot;
  }
  return next;
}

export class UsageMonitor extends Context.Service<
  UsageMonitor,
  {
    readonly snapshots: Stream.Stream<ReadonlyArray<UsageSnapshot>, UsageMonitorError>;
    readonly refresh: (tier: UsageMonitorTier) => Effect.Effect<void, UsageMonitorError>;
    readonly setCredential: (
      input: UsageMonitorCredentialInput,
    ) => Effect.Effect<void, UsageMonitorError>;
    readonly clear: Effect.Effect<void, UsageMonitorError>;
  }
>()("@coop-code/server/usage/UsageMonitor") {}

const MINUTE = 60_000;
const MANUAL_CLI_INTERVAL = MINUTE;
const credentialName = (provider: string) => "usage-monitor-" + provider;
const apiProviders = new Set<ProviderId>(UsageApiProviderIds);
function isApiProvider(provider: ProviderId): provider is (typeof UsageApiProviderIds)[number] {
  return apiProviders.has(provider);
}
function sourceConfig(settings: UsageMonitorSettings, provider: ProviderId) {
  if (isApiProvider(provider))
    return {
      tier: "api" as const,
      source: "api" as const,
      added: usageApiProviderAdded(settings, provider),
      enabled: settings.api[provider],
      configKey: provider === "xai" ? (settings.xaiTeamId ?? "") : "api",
      consentSince: 0,
    };
  const config = settings.subscription;
  const entry = config[provider];
  return {
    tier: "subscription" as const,
    source: entry.source,
    added: subscriptionQuotaProviderAdded(config, provider),
    enabled: subscriptionQuotaEnabled(config, provider),
    configKey: JSON.stringify([entry.source, config.consentAt, entry.consentAt]),
    consentSince: Math.max(Date.parse(config.consentAt ?? ""), Date.parse(entry.consentAt ?? "")),
  };
}

export const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const secrets = yield* ServerSecretStore;
  const sources = yield* UsageMonitorProviders;
  const lock = yield* Semaphore.make(1);
  const cache = yield* SubscriptionRef.make<ReadonlyMap<ProviderId, Snapshot>>(new Map());
  const getSettings = settings.getNonSecretSettings.pipe(
    Effect.map((value) => value.usageMonitoring),
  );
  const ids = [...UsageApiProviderIds, ...SubscriptionQuotaProviderIds];

  const snapshots = Effect.gen(function* () {
    const config = yield* getSettings;
    const cached = yield* SubscriptionRef.get(cache);
    return ids.flatMap((provider): readonly UsageSnapshot[] => {
      const { added, enabled, tier, source, configKey } = sourceConfig(config, provider);
      if (!added) return [];
      const entry = cached.get(provider);
      if (enabled && entry?.configKey === configKey) return [entry.snapshot];
      return [
        {
          provider,
          tier,
          source,
          checkedAt: null,
          ...emptyUsageSnapshotData(enabled ? "ready" : "disabled"),
        },
      ];
    });
  }).pipe(Effect.mapError(() => new UsageMonitorError({ operation: "read" })));

  const withKey = Effect.fn("UsageMonitor.readWithKey")(
    function* (
      provider: UsageCredentialProviderId,
      use: (key: Redacted.Redacted<string>) => Effect.Effect<UsageReading>,
    ) {
      const stored = yield* secrets.get(credentialName(provider));
      return Option.isNone(stored)
        ? emptyUsageSnapshotData("missingKey")
        : yield* use(Redacted.make(new TextDecoder().decode(stored.value)));
    },
    Effect.orElseSucceed(() => emptyUsageSnapshotData("unavailable")),
  );

  const refresh = Effect.fn("UsageMonitor.refresh")(
    function* (tier: UsageMonitorTier, automatic = false) {
      for (const provider of tier === "api" ? UsageApiProviderIds : SubscriptionQuotaProviderIds) {
        const config = yield* getSettings;
        const selection = sourceConfig(config, provider);
        if (!selection.enabled || (automatic && config.subscription.refresh === "manual")) continue;

        const now = yield* Clock.currentTimeMillis;
        const previous = (yield* SubscriptionRef.get(cache)).get(provider);
        const last = previous?.snapshot.checkedAt;
        const interval = automatic
          ? (config.subscription.refresh === "30m" ? 30 : 15) * MINUTE
          : selection.source === "cli"
            ? MANUAL_CLI_INTERVAL
            : 0;
        if (last && now - Date.parse(last) < interval) continue;

        let data: UsageReading;
        if (isApiProvider(provider)) {
          data =
            provider === "xai" && config.xaiTeamId === null
              ? emptyUsageSnapshotData("missingTeam")
              : yield* withKey(provider, (key) =>
                  sources.api.read({ provider, key, now, teamId: config.xaiTeamId }),
                );
        } else {
          const input = {
            provider,
            source: config.subscription[provider].source,
            since: selection.consentSince,
            now,
          };
          data =
            isUsagePlanProvider(provider) && input.source === "api"
              ? yield* withKey(provider, (key) => sources.subscription.read({ ...input, key }))
              : yield* sources.subscription.read(input);
        }
        const latest = sourceConfig(yield* getSettings, provider);
        if (!latest.enabled || latest.configKey !== selection.configKey) continue;
        const snapshot: UsageSnapshot = {
          provider,
          tier,
          source: selection.source,
          checkedAt: DateTime.formatIso(yield* DateTime.now),
          ...data,
        };
        yield* SubscriptionRef.update(cache, (entries) => {
          const kept = keepLastGoodReading(entries.get(provider), snapshot, selection.configKey);
          return new Map(entries).set(provider, {
            snapshot: kept,
            configKey: selection.configKey,
          });
        });
      }
    },
    (effect) => lock.withPermits(1)(effect),
    Effect.mapError(() => new UsageMonitorError({ operation: "refresh" })),
  );

  const clearSnapshot = (provider: ProviderId) =>
    SubscriptionRef.update(cache, (entries) => {
      const next = new Map(entries);
      next.delete(provider);
      return next;
    });

  yield* Effect.sleep("15 minutes").pipe(
    Effect.andThen(refresh("subscription", true)),
    Effect.ignore,
    Effect.forever,
    Effect.forkScoped,
  );

  return UsageMonitor.of({
    snapshots: Stream.merge(
      SubscriptionRef.changes(cache),
      settings.streamNonSecretSettingsChanges,
    ).pipe(Stream.mapEffect(() => snapshots)),
    refresh,
    setCredential: Effect.fn("UsageMonitor.setCredential")(
      function* ({ provider, key }: UsageMonitorCredentialInput) {
        const name = credentialName(provider);
        if (key === null) {
          yield* secrets.remove(name);
        } else {
          const raw = Redacted.value(key);
          if (raw.length > 1_024 || !/^[\x21-\x7e]+$/u.test(raw)) {
            return yield* new UsageMonitorError({ operation: "credential" });
          }
          yield* secrets.set(name, new TextEncoder().encode(raw));
        }
        yield* clearSnapshot(provider);
      },
      (effect) => lock.withPermits(1)(effect),
      Effect.mapError(() => new UsageMonitorError({ operation: "credential" })),
    ),
    clear: lock
      .withPermits(1)(
        Effect.gen(function* () {
          const current = yield* getSettings;
          const api = Object.fromEntries(UsageApiProviderIds.map((provider) => [provider, false]));
          const apiAdded = Object.fromEntries(
            UsageApiProviderIds.map((provider) => [
              provider,
              usageApiProviderAdded(current, provider),
            ]),
          );
          const subscriptions = Object.fromEntries(
            SubscriptionQuotaProviderIds.map((provider) => [
              provider,
              {
                added: subscriptionQuotaProviderAdded(current.subscription, provider),
                enabled: false,
                consentAt: null,
              },
            ]),
          );
          yield* settings.updateSettings({
            usageMonitoring: {
              api,
              apiAdded,
              subscription: { ...subscriptions, enabled: false, consentAt: null },
            },
          });
          yield* SubscriptionRef.set(cache, new Map());
          yield* sources.clearLocal;
          yield* Effect.forEach(
            UsageCredentialProviderIds,
            (provider) => secrets.remove(credentialName(provider)),
            { discard: true },
          );
        }),
      )
      .pipe(Effect.mapError(() => new UsageMonitorError({ operation: "clear" }))),
  });
});

export const layer = Layer.effect(UsageMonitor, make);
