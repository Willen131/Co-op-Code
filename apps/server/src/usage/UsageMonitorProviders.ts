import {
  isUsagePlanProvider,
  type SubscriptionQuotaProviderId,
  type SubscriptionQuotaSource,
  type UsageApiProviderId,
  type UsageSnapshot,
} from "@coop-code/contracts";
import type { UsageProvider } from "@coop-code/provider-core/server/usage";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import { HttpClient } from "effect/http";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";

import {
  emptyUsageSnapshotData,
  makeOfficialUsageProvider,
  type UsageReading,
} from "./OfficialUsageAdapters.ts";

export class UsageMonitorProviders extends Context.Service<
  UsageMonitorProviders,
  {
    readonly api: UsageProvider<
      {
        readonly provider: UsageApiProviderId;
        readonly key: Redacted.Redacted<string>;
        readonly now: number;
        readonly teamId?: string | null;
      },
      UsageReading
    >;
    readonly subscription: UsageProvider<
      {
        readonly provider: SubscriptionQuotaProviderId;
        readonly source: SubscriptionQuotaSource;
        readonly since: number;
        readonly key?: Redacted.Redacted<string>;
        readonly now: number;
      },
      UsageReading
    >;
    readonly clearLocal: Effect.Effect<void>;
  }
>()("@coop-code/server/usage/UsageMonitorProviders") {}

const driverKinds = { codex: "codex", claude: "claudeAgent", antigravity: "antigravity" } as const;

export const layer = Layer.effect(
  UsageMonitorProviders,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const instances = yield* ProviderInstanceRegistry;
    const providers = yield* ProviderRegistry;
    const official = makeOfficialUsageProvider(http);

    const subscription: UsageMonitorProviders["Service"]["subscription"] = {
      read: Effect.fn("UsageMonitorProviders.readSubscription")(
        function* ({ provider, source, since, now, key }) {
          if (isUsagePlanProvider(provider)) {
            if (source !== "api") return emptyUsageSnapshotData("unsupported");
            return key
              ? yield* official.readPlan({ provider, key, now })
              : emptyUsageSnapshotData("missingKey");
          }
          if (source === "local") {
            const observations =
              provider === "claude"
                ? yield* Effect.forEach(
                    (yield* instances.listInstances).filter(
                      (entry) => entry.enabled && entry.driverKind === driverKinds.claude,
                    ),
                    (entry) =>
                      Effect.map(
                        entry.observedSubscriptionUsage?.read ?? Effect.undefined,
                        (limits) => ({
                          instanceId: entry.instanceId,
                          displayName: entry.displayName,
                          limits,
                        }),
                      ),
                  )
                : (yield* providers.getProviders)
                    .filter((entry) => entry.enabled && entry.driver === driverKinds[provider])
                    .map((entry) => ({
                      instanceId: entry.instanceId,
                      displayName: entry.displayName,
                      limits: entry.usageLimits,
                    }));
            const accounts = observations.flatMap(
              ({ instanceId, displayName, limits }): UsageSnapshot["accounts"] => {
                if (
                  !limits ||
                  limits.unavailable?.reason === "unsupported" ||
                  Date.parse(limits.checkedAt) < since
                )
                  return [];
                const windows = limits.windows.filter(
                  ({ resetsAt }) => resetsAt === undefined || Date.parse(resetsAt) > now,
                );
                return windows.length === 0
                  ? []
                  : [
                      {
                        id: instanceId,
                        label: displayName ?? instanceId,
                        checkedAt: limits.checkedAt,
                        windows,
                        status: "ok",
                      },
                    ];
              },
            );
            return {
              status: accounts.length > 0 ? ("ok" as const) : ("noLocalData" as const),
              accounts,
              amounts: [],
            };
          }

          if (provider !== "codex" || source !== "cli")
            return emptyUsageSnapshotData("unsupported");
          const sources = (yield* instances.listInstances).flatMap(
            ({ enabled, driverKind, instanceId, displayName, readSubscriptionUsage }) =>
              enabled && driverKind === driverKinds.codex && readSubscriptionUsage
                ? [{ instanceId, displayName, readSubscriptionUsage }]
                : [],
          );
          if (sources.length === 0) return emptyUsageSnapshotData("unsupported");
          const accounts = yield* Effect.forEach(
            sources,
            ({ instanceId, displayName, readSubscriptionUsage }) =>
              readSubscriptionUsage.pipe(
                Effect.orElseSucceed(() => null),
                Effect.map((limits): UsageSnapshot["accounts"][number] => {
                  const windows = limits?.windows ?? [];
                  return {
                    id: instanceId,
                    label: displayName ?? instanceId,
                    checkedAt: limits?.checkedAt ?? DateTime.formatIso(DateTime.makeUnsafe(now)),
                    status:
                      limits === null ? "unavailable" : windows.length === 0 ? "noLocalData" : "ok",
                    windows,
                  };
                }),
              ),
          );
          return {
            status: accounts.some(({ status }) => status === "ok")
              ? ("ok" as const)
              : ("unavailable" as const),
            accounts,
            amounts: [],
          };
        },
        Effect.timeout("45 seconds"),
        Effect.orElseSucceed(() => emptyUsageSnapshotData("unavailable")),
      ),
    };
    return {
      api: official,
      subscription,
      clearLocal: instances.listInstances.pipe(
        Effect.flatMap((entries) =>
          Effect.forEach(
            entries,
            (entry) => entry.observedSubscriptionUsage?.clear ?? Effect.void,
            { discard: true },
          ),
        ),
      ),
    };
  }),
);
