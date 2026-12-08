import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it, assert } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@coop-code/contracts";
import { createModelCapabilities } from "@coop-code/shared/model";
import type { ProviderInstance } from "@coop-code/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@coop-code/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@coop-code/provider-core/server/ProviderLatestVersions";

import * as ServerConfig from "../config.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { readProviderStatusCache, resolveProviderStatusCachePath } from "./providerStatusCache.ts";

const ACP_DRIVER = ProviderDriverKind.make("acpRegistry");
const ACP_INSTANCE_ID = ProviderInstanceId.make("acpRegistry_demo");

const emptyCapabilities = createModelCapabilities({ optionDescriptors: [] });
const reasoningCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "reasoning",
      label: "Reasoning",
      type: "select",
      options: [{ id: "high", label: "High", isDefault: true }],
    },
  ],
});

const makeAcpProvider = (overrides?: Partial<ServerProvider>): ServerProvider => ({
  instanceId: ACP_INSTANCE_ID,
  driver: ACP_DRIVER,
  enabled: true,
  installed: false,
  version: null,
  status: "warning",
  auth: { status: "unknown" },
  checkedAt: "2026-12-07T00:00:00.000Z",
  models: [{ slug: "default", name: "Default", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const makeRegistryLayer = (
  instances: ReadonlyArray<ProviderInstance>,
  configLayer?: ReturnType<typeof ServerConfig.layerTest>,
) => {
  const layerInstanceRegistry = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(instances.find((instance) => instance.instanceId === instanceId)),
    listInstances: Effect.succeed(instances),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
  });
  const layerMutator = Layer.succeed(
    ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
    {
      reconcile: () => Effect.void,
      rebuild: () => Effect.void,
      reloadSecrets: () => Effect.void,
      applySecret: () => Effect.succeed([]),
    },
  );
  const layerManifest = Layer.succeed(ModelManifest.ModelManifest, {
    current: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
    refresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
    forceRefresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
    refreshOnDemand: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
    refreshInBackground: Effect.void,
  });
  return ProviderRegistry.layer.pipe(
    Layer.provideMerge(layerInstanceRegistry),
    Layer.provideMerge(layerManifest),
    Layer.provideMerge(
      Layer.effect(ProviderLatestVersions.ProviderLatestVersions, ProviderLatestVersions.make([])),
    ),
    Layer.provide(layerMutator),
    Layer.provideMerge(
      configLayer ??
        ServerConfig.layerTest(process.cwd(), { prefix: "coop-provider-registry-install-" }),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
};

describe("ProviderRegistry installState and capabilitiesProbed", () => {
  it.effect(
    "broadcasts installing at 0s, keeps manual refresh at 10s non-blocking, and pushes ready within 2s after a 40s install",
    () =>
      Effect.gen(function* () {
        const snapshotRef = yield* Ref.make(makeAcpProvider());
        const sourcePubSub = yield* PubSub.unbounded<ServerProvider>();
        const installRelease = yield* Deferred.make<void>();
        const installStarted = yield* Deferred.make<void>();
        const installCancelled = yield* Ref.make(false);
        const invalidations = yield* Ref.make(0);
        const refreshCalls = yield* Ref.make(0);

        const publishSnapshot = (next: ServerProvider) =>
          Ref.set(snapshotRef, next).pipe(Effect.andThen(PubSub.publish(sourcePubSub, next)));

        const installingSnapshot = makeAcpProvider({
          checkedAt: "2026-12-07T00:00:00.000Z",
          installState: {
            phase: "installing",
            startedAt: "2026-12-07T00:00:00.000Z",
            packageId: "@demo/acp-agent",
            message: "Installing ACP agent package...",
          },
          message: "Installing ACP agent package...",
        });
        const readySnapshot = makeAcpProvider({
          installed: true,
          version: "2.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-12-07T00:00:40.000Z",
          nativeSessions: { canList: true, canLoad: true, canResume: true },
          installState: {
            phase: "ready",
            startedAt: "2026-12-07T00:00:00.000Z",
            finishedAt: "2026-12-07T00:00:40.000Z",
            packageId: "@demo/acp-agent",
          },
          models: [
            {
              slug: "demo-primary",
              name: "Demo Primary",
              isCustom: false,
              isDefault: true,
              capabilities: reasoningCapabilities,
              capabilitiesProbed: true,
            },
            {
              slug: "demo-secondary",
              name: "Demo Secondary",
              isCustom: false,
              capabilities: null,
              capabilitiesProbed: false,
            },
          ],
        });

        const instance = {
          instanceId: ACP_INSTANCE_ID,
          driverKind: ACP_DRIVER,
          continuationIdentity: { driverKind: ACP_DRIVER, continuationKey: "acpRegistry:demo" },
          displayName: "Demo ACP",
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: ACP_DRIVER,
                  packageName: "@demo/acp-agent",
                }),
              ),
            getSnapshot: Ref.get(snapshotRef),
            refresh: Ref.update(refreshCalls, (count) => count + 1).pipe(
              Effect.andThen(Ref.get(snapshotRef)),
            ),
            streamChanges: Stream.fromPubSub(sourcePubSub),
            applyUsageLimits: () => Effect.void,
          },
          invalidateCaches: Ref.update(invalidations, (count) => count + 1),
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        } satisfies ProviderInstance;

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const broadcasts = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
          const collector = yield* Stream.runForEach(registry.streamChanges, (providers) =>
            Queue.offer(broadcasts, providers),
          ).pipe(Effect.forkScoped({ startImmediately: true }));

          const installFiber = yield* Effect.gen(function* () {
            yield* publishSnapshot(installingSnapshot);
            yield* Deferred.succeed(installStarted, undefined);
            yield* Effect.sleep("40 seconds");
            yield* Deferred.await(installRelease);
            yield* publishSnapshot(readySnapshot);
          }).pipe(
            Effect.onInterrupt(() => Ref.set(installCancelled, true)),
            Effect.forkScoped,
          );

          yield* Deferred.await(installStarted);
          const atZero = yield* Queue.take(broadcasts);
          assert.strictEqual(atZero[0]?.installState?.phase, "installing");
          assert.strictEqual(atZero[0]?.modelsRetained, undefined);

          yield* TestClock.adjust("10 seconds");
          yield* registry.invalidateModelCaches({ instanceId: ACP_INSTANCE_ID });
          const atTen = yield* registry.refreshInstance(ACP_INSTANCE_ID);
          assert.strictEqual(yield* Ref.get(installCancelled), false);
          assert.strictEqual(yield* Ref.get(invalidations), 1);
          assert.strictEqual(yield* Ref.get(refreshCalls), 1);
          assert.strictEqual(atTen[0]?.installState?.phase, "installing");

          yield* TestClock.adjust("30 seconds");
          yield* Deferred.succeed(installRelease, undefined);
          yield* Fiber.join(installFiber);
          yield* TestClock.adjust("1 second");

          const readyBroadcast = yield* Queue.take(broadcasts);
          const readyProvider = readyBroadcast[0];
          assert.strictEqual(readyProvider?.status, "ready");
          assert.strictEqual(readyProvider?.installed, true);
          assert.strictEqual(readyProvider?.installState?.phase, "ready");
          assert.strictEqual(readyProvider?.modelsRetained, undefined);
          assert.deepStrictEqual(
            readyProvider?.models.map((model) => [model.slug, model.capabilitiesProbed]),
            [
              ["demo-primary", true],
              ["demo-secondary", false],
            ],
          );
          yield* Fiber.interrupt(collector);
        }).pipe(Effect.provide(makeRegistryLayer([instance])));
      }),
  );

  it("propagates install_timeout and install_failed diagnostics without retaining stale models", () => {
    const previousReady = makeAcpProvider({
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      nativeSessions: { canList: true, canLoad: true, canResume: true },
      models: [
        {
          slug: "previous-ready-model",
          name: "Previous Ready",
          isCustom: false,
          capabilities: reasoningCapabilities,
          capabilitiesProbed: true,
        },
      ],
    });

    for (const [phase, diagnostic] of [
      ["install_timeout", "npx package download timed out after 300s"],
      ["install_failed", "npm ERR! 404 Not Found - @demo/missing-agent"],
    ] as const) {
      const failedSnapshot = makeAcpProvider({
        installed: false,
        status: "error",
        checkedAt: "2026-12-07T00:05:00.000Z",
        models: [],
        installState: {
          phase,
          startedAt: "2026-12-07T00:00:00.000Z",
          finishedAt: "2026-12-07T00:05:00.000Z",
          packageId: "@demo/acp-agent",
          message: `ACP install ${phase}`,
          diagnostic,
        },
      });
      const merged = ProviderRegistry.mergeProviderSnapshot(previousReady, failedSnapshot);
      assert.deepStrictEqual(merged.installState, failedSnapshot.installState);
      assert.deepStrictEqual(merged.models, []);
      assert.strictEqual(merged.modelsRetained, undefined);

      // Even if a fallback binary is present, install failures must not mask error state with modelsRetained.
      const mergedWithPlaceholder = ProviderRegistry.mergeProviderSnapshot(previousReady, {
        ...failedSnapshot,
        installed: true,
        models: [{ slug: "default", name: "Default", isCustom: false, capabilities: null }],
      });
      assert.deepStrictEqual(mergedWithPlaceholder.installState, failedSnapshot.installState);
      assert.strictEqual(mergedWithPlaceholder.modelsRetained, undefined);
      assert.deepStrictEqual(
        mergedWithPlaceholder.models.map((model) => model.slug),
        ["default"],
      );
    }
  });

  it("preserves capabilitiesProbed tri-state semantics across runtime write-back and refreshes", () => {
    const initial = makeAcpProvider({
      installed: true,
      version: "2.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      nativeSessions: { canList: true, canLoad: true, canResume: true },
      models: [
        {
          slug: "non-default-model",
          name: "Non-default",
          isCustom: false,
          capabilities: null,
          capabilitiesProbed: false,
        },
        {
          slug: "confirmed-no-reasoning",
          name: "No Reasoning",
          isCustom: false,
          capabilities: reasoningCapabilities,
        },
        {
          slug: "still-unprobed",
          name: "Still Unprobed",
          isCustom: false,
          capabilities: null,
          capabilitiesProbed: false,
        },
      ],
    });

    const afterRuntimeWriteBack = ProviderRegistry.mergeProviderSnapshot(initial, {
      ...initial,
      checkedAt: "2026-12-07T00:01:00.000Z",
      models: [
        {
          slug: "non-default-model",
          name: "Non-default",
          isCustom: false,
          capabilities: reasoningCapabilities,
          capabilitiesProbed: true,
        },
        {
          slug: "confirmed-no-reasoning",
          name: "No Reasoning",
          isCustom: false,
          capabilities: emptyCapabilities,
          capabilitiesProbed: true,
        },
        {
          slug: "still-unprobed",
          name: "Still Unprobed",
          isCustom: false,
          capabilities: null,
          capabilitiesProbed: false,
        },
      ],
    });

    assert.deepStrictEqual(
      afterRuntimeWriteBack.models.map((model) => [
        model.slug,
        model.capabilitiesProbed,
        model.capabilities?.optionDescriptors?.length ?? null,
      ]),
      [
        ["non-default-model", true, 1],
        ["confirmed-no-reasoning", true, 0],
        ["still-unprobed", false, null],
      ],
    );

    const afterUnprobedRefresh = ProviderRegistry.mergeProviderSnapshot(afterRuntimeWriteBack, {
      ...initial,
      checkedAt: "2026-12-07T00:02:00.000Z",
      models: [
        {
          slug: "non-default-model",
          name: "Non-default",
          isCustom: false,
          capabilities: null,
          capabilitiesProbed: false,
        },
        {
          slug: "confirmed-no-reasoning",
          name: "No Reasoning",
          isCustom: false,
          capabilities: null,
          capabilitiesProbed: false,
        },
        {
          slug: "still-unprobed",
          name: "Still Unprobed",
          isCustom: false,
          capabilities: null,
          capabilitiesProbed: false,
        },
      ],
    });

    assert.deepStrictEqual(afterUnprobedRefresh.models, afterRuntimeWriteBack.models);
  });

  it.effect(
    "does not persist transient installing across restart while preserving runtime capability write-back",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "coop-registry-restart-" });
        const configLayer = ServerConfig.layerTest(process.cwd(), tempDir);
        const snapshotRef = yield* Ref.make(
          makeAcpProvider({
            installed: true,
            version: "2.0.0",
            status: "ready",
            auth: { status: "authenticated" },
            nativeSessions: { canList: true, canLoad: true, canResume: true },
            models: [
              {
                slug: "secondary-model",
                name: "Secondary",
                isCustom: false,
                capabilities: null,
                capabilitiesProbed: false,
              },
            ],
          }),
        );
        const sourcePubSub = yield* PubSub.unbounded<ServerProvider>();
        const makeInstance = (awaitingFirstCheck: boolean): ProviderInstance => ({
          instanceId: ACP_INSTANCE_ID,
          driverKind: ACP_DRIVER,
          continuationIdentity: { driverKind: ACP_DRIVER, continuationKey: "acpRegistry:demo" },
          displayName: "Demo ACP",
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: ACP_DRIVER,
                  packageName: "@demo/acp-agent",
                }),
              ),
            getSnapshot: Ref.get(snapshotRef),
            refresh: Ref.get(snapshotRef),
            isAwaitingFirstCheck: Effect.succeed(awaitingFirstCheck),
            streamChanges: Stream.fromPubSub(sourcePubSub),
            applyUsageLimits: () => Effect.void,
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        });

        const cachePath = yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const config = yield* ServerConfig.ServerConfig;
          const broadcasts = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
          const collector = yield* Stream.runForEach(registry.streamChanges, (providers) =>
            Queue.offer(broadcasts, providers),
          ).pipe(Effect.forkScoped({ startImmediately: true }));

          const runtimeWriteBack = makeAcpProvider({
            installed: true,
            version: "2.0.0",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-12-07T00:01:00.000Z",
            nativeSessions: { canList: true, canLoad: true, canResume: true },
            installState: {
              phase: "installing",
              startedAt: "2026-12-07T00:01:00.000Z",
              packageId: "@demo/acp-agent",
            },
            models: [
              {
                slug: "secondary-model",
                name: "Secondary",
                isCustom: false,
                capabilities: reasoningCapabilities,
                capabilitiesProbed: true,
              },
            ],
          });
          yield* Ref.set(snapshotRef, runtimeWriteBack);
          yield* PubSub.publish(sourcePubSub, runtimeWriteBack);
          const published = yield* Queue.take(broadcasts);
          assert.strictEqual(published[0]?.models[0]?.capabilitiesProbed, true);
          assert.strictEqual(published[0]?.installState?.phase, "installing");
          yield* Fiber.interrupt(collector);

          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: ACP_INSTANCE_ID,
          }).pipe(Effect.provideService(Path.Path, path));
          const persisted = yield* readProviderStatusCache(filePath);
          assert.strictEqual(persisted?.installState, undefined);
          assert.strictEqual(persisted?.models[0]?.capabilitiesProbed, true);
          return filePath;
        }).pipe(Effect.provide(makeRegistryLayer([makeInstance(false)], configLayer)));

        // Simulate a stale pre-crash cache file still containing transient installing state.
        const rawCached = JSON.parse(yield* fs.readFileString(cachePath)) as Record<
          string,
          unknown
        >;
        yield* fs.writeFileString(
          cachePath,
          `${JSON.stringify({ ...rawCached, installState: { phase: "installing", packageId: "@demo/acp-agent" } })}\n`,
        );

        // Reboot with awaitingFirstCheck=true so boot hydrates from disk cache.
        yield* Ref.set(
          snapshotRef,
          makeAcpProvider({
            models: [
              {
                slug: "secondary-model",
                name: "Secondary",
                isCustom: false,
                capabilities: null,
                capabilitiesProbed: false,
              },
            ],
          }),
        );
        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const booted = yield* registry.getProviders;
          assert.strictEqual(booted[0]?.installState, undefined);
          assert.strictEqual(booted[0]?.models[0]?.capabilitiesProbed, true);
          assert.deepStrictEqual(booted[0]?.models[0]?.capabilities, reasoningCapabilities);
        }).pipe(Effect.provide(makeRegistryLayer([makeInstance(true)], configLayer)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
