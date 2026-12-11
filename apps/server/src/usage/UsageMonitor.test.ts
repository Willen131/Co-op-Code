import { DEFAULT_USAGE_MONITOR_SETTINGS, type UsageSnapshot } from "@coop-code/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { UsageMonitor, make as makeMonitor } from "./UsageMonitor.ts";
import { emptyUsageSnapshotData } from "./OfficialUsageAdapters.ts";
import { UsageMonitorProviders } from "./UsageMonitorProviders.ts";

const defaults = DEFAULT_USAGE_MONITOR_SETTINGS;
const consentAt = "2026-08-01T00:00:00.000Z";
const readSnapshots = (monitor: UsageMonitor["Service"]) =>
  Stream.runHead(monitor.snapshots).pipe(Effect.map(Option.getOrThrow));

function setup() {
  const calls: string[] = [];
  const keys = new Map<string, Uint8Array>();
  const layer = Layer.mergeAll(
    ServerSettingsService.layerTest(),
    Layer.mock(ServerSecretStore)({
      get: (name) =>
        Effect.sync(() => {
          calls.push("key:" + name);
          return Option.fromNullishOr(keys.get(name));
        }),
      set: (name, value) =>
        Effect.sync(() => {
          keys.set(name, value);
        }),
      remove: (name) =>
        Effect.sync(() => {
          keys.delete(name);
        }),
    }),
    Layer.succeed(UsageMonitorProviders, {
      api: {
        read: ({ provider }) =>
          Effect.sync(() => {
            calls.push("api:" + provider);
            return {
              ...emptyUsageSnapshotData("ok"),
              amounts: [{ currency: "USD", amount: 12.3, kind: "balance" }],
            };
          }),
      },
      subscription: {
        read: ({ provider, source }) =>
          Effect.sync(() => {
            calls.push("subscription:" + provider + ":" + source);
            return emptyUsageSnapshotData("unavailable");
          }),
      },
      clearLocal: Effect.sync(() => {
        calls.push("clear");
      }),
    }),
  );
  return { calls, keys, layer: Layer.provideMerge(Layer.effect(UsageMonitor, makeMonitor), layer) };
}

it.effect(
  "a default usage refresh never reads credentials or invokes any subscription source",
  () => {
    const { calls, layer } = setup();
    return Effect.gen(function* () {
      const monitor = yield* UsageMonitor;
      const settings = yield* ServerSettingsService;
      yield* monitor.refresh("api");
      yield* monitor.refresh("subscription");
      yield* TestClock.adjust("30 minutes");
      assert.deepEqual(calls, []);
      assert.deepEqual(yield* readSnapshots(monitor), []);

      yield* settings.updateSettings({
        usageMonitoring: {
          apiAdded: { anthropic: true },
          subscription: {
            enabled: true,
            consentAt,
            codex: { added: true, enabled: true },
            "minimax-plan-cn": { added: true },
          },
        },
      });
      yield* monitor.refresh("api");
      yield* monitor.refresh("subscription");
      assert.deepEqual(calls, []);
      assert.deepEqual(
        (yield* readSnapshots(monitor)).map(({ provider, status }) => [provider, status]),
        [
          ["anthropic", "disabled"],
          ["codex", "disabled"],
          ["minimax-plan-cn", "disabled"],
        ],
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "uses only enabled official sources with saved keys and clears only monitor credentials",
  () => {
    const { calls, keys, layer } = setup();
    return Effect.gen(function* () {
      const monitor = yield* UsageMonitor;
      const settings = yield* ServerSettingsService;
      keys.set("unrelated-key", new Uint8Array());
      yield* monitor.setCredential({
        provider: "deepseek",
        key: Redacted.make("example-test-key"),
      });
      yield* monitor.refresh("api");
      assert.deepEqual(calls, []);
      yield* settings.updateSettings({
        usageMonitoring: { ...defaults, api: { ...defaults.api, deepseek: true, openai: true } },
      });
      yield* monitor.refresh("api");
      assert.sameMembers(calls, [
        "key:usage-monitor-deepseek",
        "api:deepseek",
        "key:usage-monitor-openai",
      ]);
      const snapshots = yield* readSnapshots(monitor);
      assert.deepEqual(snapshots.find((entry) => entry.provider === "deepseek")?.amounts, [
        { currency: "USD", amount: 12.3, kind: "balance" },
      ]);
      assert.strictEqual(
        snapshots.find((entry) => entry.provider === "openai")?.status,
        "missingKey",
      );
      yield* monitor.clear;
      assert.deepEqual([...keys.keys()], ["unrelated-key"]);
      const cleared = (yield* settings.getSettings).usageMonitoring;
      assert.deepEqual(cleared.api, defaults.api);
      assert.isTrue(cleared.apiAdded.deepseek);
      assert.deepEqual(
        (yield* readSnapshots(monitor)).map(({ provider, status, checkedAt }) => [
          provider,
          status,
          checkedAt,
        ]),
        [
          ["openai", "disabled", null],
          ["deepseek", "disabled", null],
        ],
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect("gates usage and plan requests on the vendor's own configuration and credentials", () => {
  const { calls, layer } = setup();
  return Effect.gen(function* () {
    const monitor = yield* UsageMonitor;
    const settings = yield* ServerSettingsService;
    yield* monitor.setCredential({ provider: "xai", key: Redacted.make("test-team-key") });
    yield* monitor.setCredential({ provider: "minimax-cn", key: Redacted.make("test-api-key") });
    yield* settings.updateSettings({
      usageMonitoring: {
        apiAdded: { xai: true },
        api: { xai: true },
        subscription: {
          enabled: true,
          consentAt,
          "minimax-plan-cn": { added: true, enabled: true, consentAt },
        },
      },
    });
    yield* monitor.refresh("api");
    assert.deepEqual(calls, []);
    yield* monitor.refresh("subscription");
    assert.deepEqual(calls, ["key:usage-monitor-minimax-plan-cn"]);
    assert.deepEqual(
      (yield* readSnapshots(monitor)).map(({ provider, status }) => [provider, status]),
      [
        ["xai", "missingTeam"],
        ["minimax-plan-cn", "missingKey"],
      ],
    );

    yield* monitor.setCredential({
      provider: "minimax-plan-cn",
      key: Redacted.make("test-plan-key"),
    });
    yield* settings.updateSettings({ usageMonitoring: { xaiTeamId: "test-team" } });
    yield* monitor.refresh("api");
    yield* monitor.refresh("subscription");
    assert.deepEqual(calls.slice(1), [
      "key:usage-monitor-xai",
      "api:xai",
      "key:usage-monitor-minimax-plan-cn",
      "subscription:minimax-plan-cn:api",
    ]);

    yield* settings.updateSettings({
      usageMonitoring: {
        subscription: { "minimax-plan-cn": { added: false, enabled: false, consentAt: null } },
      },
    });
    yield* monitor.refresh("subscription");
    assert.lengthOf(calls, 5);
    assert.deepEqual(
      (yield* readSnapshots(monitor)).map(({ provider }) => provider),
      ["xai"],
    );
  }).pipe(Effect.provide(layer));
});

it.effect(
  "uses the confirmed mode only and schedules no more often than the configured interval",
  () => {
    const { calls, layer } = setup();
    return Effect.gen(function* () {
      const monitor = yield* UsageMonitor;
      const settings = yield* ServerSettingsService;
      const confirmedAt = DateTime.formatIso(yield* DateTime.now);
      const subscription = {
        ...defaults.subscription,
        enabled: true,
        consentAt: confirmedAt,
        codex: { enabled: true, consentAt: confirmedAt, source: "cli" as const },
      };
      yield* settings.updateSettings({ usageMonitoring: { ...defaults, subscription } });
      yield* TestClock.adjust("15 minutes");
      assert.deepEqual(calls, []);
      yield* monitor.refresh("subscription");
      const codex = (entries: readonly UsageSnapshot[]) =>
        entries.find((entry) => entry.provider === "codex");
      assert.strictEqual(codex(yield* readSnapshots(monitor))?.status, "unavailable");
      yield* monitor.refresh("subscription");
      assert.deepEqual(calls, ["subscription:codex:cli"]);
      yield* settings.updateSettings({
        usageMonitoring: { ...defaults, subscription: { ...subscription, refresh: "30m" } },
      });
      yield* TestClock.adjust("15 minutes");
      assert.deepEqual(calls, ["subscription:codex:cli"]);
      yield* TestClock.adjust("15 minutes");
      assert.deepEqual(calls, ["subscription:codex:cli", "subscription:codex:cli"]);
      yield* settings.updateSettings({
        usageMonitoring: { ...defaults, subscription: { ...subscription, enabled: false } },
      });
      yield* TestClock.adjust("30 minutes");
      assert.lengthOf(calls, 2);
      assert.strictEqual(codex(yield* readSnapshots(monitor))?.status, "disabled");
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "keeps the last good reading when a subsequent refresh transiently returns unavailable",
  () => {
    let attempt = 0;
    const keys = new Map<string, Uint8Array>([
      ["usage-monitor-deepseek", new TextEncoder().encode("test-deepseek-key")],
    ]);
    const layer = Layer.provideMerge(
      Layer.effect(UsageMonitor, makeMonitor),
      Layer.mergeAll(
        ServerSettingsService.layerTest(),
        Layer.mock(ServerSecretStore)({
          get: (name) => Effect.sync(() => Option.fromNullishOr(keys.get(name))),
          set: (name, value) => Effect.sync(() => void keys.set(name, value)),
          remove: (name) => Effect.sync(() => void keys.delete(name)),
        }),
        Layer.succeed(UsageMonitorProviders, {
          api: {
            read: () =>
              Effect.sync(() => {
                attempt += 1;
                return attempt === 1
                  ? {
                      ...emptyUsageSnapshotData("ok"),
                      amounts: [{ currency: "USD", amount: 42.5, kind: "balance" }],
                    }
                  : emptyUsageSnapshotData("unavailable");
              }),
          },
          subscription: {
            read: () => Effect.succeed(emptyUsageSnapshotData("unavailable")),
          },
          clearLocal: Effect.void,
        }),
      ),
    );
    return Effect.gen(function* () {
      const monitor = yield* UsageMonitor;
      const settings = yield* ServerSettingsService;
      yield* settings.updateSettings({
        usageMonitoring: {
          apiAdded: { deepseek: true },
          api: { deepseek: true },
        },
      });
      yield* monitor.refresh("api");
      const first = (yield* readSnapshots(monitor)).find((s) => s.provider === "deepseek");
      assert.strictEqual(first?.status, "ok");
      assert.strictEqual(first?.amounts[0]?.amount, 42.5);

      yield* monitor.refresh("api");
      const afterFailure = (yield* readSnapshots(monitor)).find((s) => s.provider === "deepseek");
      assert.strictEqual(afterFailure?.status, "ok");
      assert.strictEqual(afterFailure?.amounts[0]?.amount, 42.5);

      // Clearing the credential invalidates the kept reading so missingKey surfaces immediately.
      yield* monitor.setCredential({ provider: "deepseek", key: null });
      yield* monitor.refresh("api");
      const afterRemove = (yield* readSnapshots(monitor)).find((s) => s.provider === "deepseek");
      assert.strictEqual(afterRemove?.status, "missingKey");
    }).pipe(Effect.provide(layer));
  },
);
