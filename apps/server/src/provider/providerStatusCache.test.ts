import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@coop-code/contracts";
import { createModelCapabilities } from "@coop-code/shared/model";
import { assert, it } from "@effect/vitest";

import {
  hydrateCachedProvider,
  isCachedProviderCorrelated,
  readProviderStatusCache,
  writeProviderStatusCache,
} from "./providerStatusCache.ts";

const emptyCapabilities = createModelCapabilities({ optionDescriptors: [] });
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const makeProvider = (
  provider: ProviderDriverKind,
  overrides?: Partial<ServerProvider>,
): ServerProvider => ({
  instanceId: defaultInstanceIdForDriver(provider),
  driver: provider,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-11T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

it.layer(NodeServices.layer)("providerStatusCache", (it) => {
  it.effect("hydrates session capabilities and accepts older cache files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const filePath = path.join(yield* fs.makeTempDirectoryScoped(), "antigravity.json");
      const driver = ProviderDriverKind.make("antigravity");
      const fallbackProvider = makeProvider(driver, {
        auth: { status: "unknown", type: "oauth-personal" },
        supportedRuntimeModes: ["approval-required"],
        workspaceSnapshots: [],
      });
      const provider = makeProvider(driver, {
        auth: { status: "authenticated", type: "oauth-personal" },
        slashCommands: [{ name: "compact" }],
        supportedRuntimeModes: ["approval-required", "auto"],
        workspaceSnapshots: [
          {
            cwd: "/project",
            checkedAt: fallbackProvider.checkedAt,
            slashCommands: [{ name: "goal" }],
            skills: [],
          },
        ],
      });
      yield* writeProviderStatusCache({ filePath, provider });
      const cachedProvider = yield* readProviderStatusCache(filePath);
      assert.isDefined(cachedProvider);
      assert.deepStrictEqual(hydrateCachedProvider({ cachedProvider, fallbackProvider }), provider);

      const legacy = makeProvider(driver, { slashCommands: provider.slashCommands });
      yield* fs.writeFileString(filePath, JSON.stringify(legacy));
      const oldCache = yield* readProviderStatusCache(filePath);
      assert.isDefined(oldCache);
      const hydrated = hydrateCachedProvider({ cachedProvider: oldCache, fallbackProvider });
      assert.deepStrictEqual(
        hydrated.supportedRuntimeModes,
        fallbackProvider.supportedRuntimeModes,
      );
      assert.deepStrictEqual(hydrated.workspaceSnapshots, fallbackProvider.workspaceSnapshots);
      assert.deepStrictEqual(hydrated.slashCommands, legacy.slashCommands);
      assert.strictEqual(hydrated.auth.type, fallbackProvider.auth.type);
    }),
  );

  it("rejects cached capabilities from a different authentication method", () => {
    const driver = ProviderDriverKind.make("antigravity");
    const fallbackProvider = makeProvider(driver, {
      auth: { status: "unknown", type: "gemini-api-key" },
    });
    for (const auth of [
      { status: "authenticated", type: "oauth-personal" },
      { status: "authenticated" },
      { status: "unauthenticated" },
    ] as const) {
      const cachedProvider = makeProvider(driver, {
        auth,
        slashCommands: [{ name: "goal" }],
      });
      assert.strictEqual(
        hydrateCachedProvider({ cachedProvider, fallbackProvider }),
        fallbackProvider,
      );
    }
  });

  it("hydrates cached provider status while preserving current settings-derived models", () => {
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      models: [
        {
          slug: "gpt-5-mini",
          name: "GPT-5 Mini",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      message: "Cached message",
      skills: [
        {
          name: "github:gh-fix-ci",
          path: "/tmp/skills/gh-fix-ci/SKILL.md",
          enabled: true,
          displayName: "CI Debug",
        },
      ],
    });
    const fallbackCodex = makeProvider(CODEX_DRIVER, {
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      message: "Pending refresh",
    });

    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      {
        ...fallbackCodex,
        models: [
          ...fallbackCodex.models,
          {
            slug: "gpt-5-mini",
            name: "GPT-5 Mini",
            isCustom: false,
            capabilities: emptyCapabilities,
          },
        ],
        installed: cachedCodex.installed,
        version: cachedCodex.version,
        status: cachedCodex.status,
        auth: cachedCodex.auth,
        checkedAt: cachedCodex.checkedAt,
        slashCommands: cachedCodex.slashCommands,
        skills: cachedCodex.skills,
        message: cachedCodex.message,
      },
    );
  });

  it("does not resurrect cached custom models that settings no longer declare", () => {
    const builtIn = {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      capabilities: emptyCapabilities,
    } as const;
    const removedCustom = {
      slug: "removed-custom",
      name: "removed-custom",
      isCustom: true,
      capabilities: emptyCapabilities,
    } as const;
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      models: [builtIn, removedCustom],
      workspaceSnapshots: [
        {
          cwd: "/project",
          checkedAt: "2026-04-11T00:00:00.000Z",
          slashCommands: [],
          skills: [],
          models: [builtIn, removedCustom],
        },
      ],
    });
    const fallbackCodex = makeProvider(CODEX_DRIVER, { models: [builtIn] });

    const hydrated = hydrateCachedProvider({
      cachedProvider: cachedCodex,
      fallbackProvider: fallbackCodex,
    });
    assert.deepStrictEqual(hydrated.models, [builtIn]);
    assert.deepStrictEqual(hydrated.workspaceSnapshots?.[0]?.models, [builtIn]);
    assert.strictEqual(hydrated.workspaceSnapshots?.[0]?.modelsPending, true);
  });

  it("ignores stale cached enabled state when the provider is now disabled", () => {
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      message: "Cached ready status",
    });
    const disabledFallback = makeProvider(CODEX_DRIVER, {
      enabled: false,
      installed: false,
      version: null,
      status: "disabled",
      auth: { status: "unknown" },
      message: "Codex is disabled in Co-op Code settings.",
    });

    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedCodex,
        fallbackProvider: disabledFallback,
      }),
      disabledFallback,
    );
  });

  it("rejects cached snapshots that are not correlated to the fallback instance", () => {
    const fallbackCodex = makeProvider(CODEX_DRIVER, {
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const legacyCachedCodex = {
      provider: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-10T12:00:00.000Z",
      models: [
        {
          slug: "cached-legacy-model",
          name: "Cached Legacy Model",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      slashCommands: [],
      skills: [],
    } as unknown as ServerProvider;
    const mismatchedCachedCodex = makeProvider(CODEX_DRIVER, {
      instanceId: ProviderInstanceId.make("codex_personal"),
    });

    assert.strictEqual(
      isCachedProviderCorrelated({
        cachedProvider: legacyCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      false,
    );
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: legacyCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      fallbackCodex,
    );
    assert.strictEqual(
      isCachedProviderCorrelated({
        cachedProvider: mismatchedCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      false,
    );
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: mismatchedCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      fallbackCodex,
    );
  });

  it("strips transient installing installState on hydration while keeping probed capabilities", () => {
    const acpDriver = ProviderDriverKind.make("acpRegistry");
    const instanceId = ProviderInstanceId.make("acpRegistry_demo");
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
    const fallbackAcp = makeProvider(acpDriver, {
      instanceId,
      installed: false,
      status: "warning",
      models: [
        {
          slug: "default",
          name: "Default",
          isCustom: false,
          capabilities: null,
          capabilitiesProbed: false,
        },
      ],
    });
    const cachedInstalling = makeProvider(acpDriver, {
      instanceId,
      installed: false,
      status: "warning",
      installState: {
        phase: "installing",
        startedAt: "2026-04-11T00:00:00.000Z",
        packageId: "@demo/acp-agent",
        message: "Installing ACP agent...",
      },
      models: [
        {
          slug: "default",
          name: "Default",
          isCustom: false,
          capabilities: reasoningCapabilities,
          capabilitiesProbed: true,
        },
        {
          slug: "fast-no-reasoning",
          name: "Fast",
          isCustom: false,
          capabilities: emptyCapabilities,
          capabilitiesProbed: true,
        },
      ],
    });

    const hydrated = hydrateCachedProvider({
      cachedProvider: cachedInstalling,
      fallbackProvider: fallbackAcp,
    });
    assert.strictEqual(hydrated.installState, undefined);
    assert.deepStrictEqual(hydrated.models, cachedInstalling.models);

    const terminalInstallState = {
      phase: "install_timeout",
      startedAt: "2026-04-11T00:00:00.000Z",
      finishedAt: "2026-04-11T00:05:00.000Z",
      diagnostic: "npx timed out after 300s",
    } as const;
    const hydratedTerminal = hydrateCachedProvider({
      cachedProvider: { ...cachedInstalling, installState: terminalInstallState },
      fallbackProvider: fallbackAcp,
    });
    assert.deepStrictEqual(hydratedTerminal.installState, terminalInstallState);
  });

  it.effect("strips transient installing state when writing cache to disk", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "coop-status-cache-" });
      const filePath = path.join(tempDir, "acpRegistry_demo.json");
      const acpDriver = ProviderDriverKind.make("acpRegistry");
      const instanceId = ProviderInstanceId.make("acpRegistry_demo");
      const probedModel = {
        slug: "acp-probed",
        name: "ACP Probed",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [{ id: "thinking", label: "Thinking", type: "boolean" }],
        }),
        capabilitiesProbed: true,
      } as const;

      yield* writeProviderStatusCache({
        filePath,
        provider: makeProvider(acpDriver, {
          instanceId,
          installed: false,
          status: "warning",
          installState: {
            phase: "installing",
            startedAt: "2026-04-11T00:00:00.000Z",
            packageId: "@demo/acp-agent",
          },
          models: [probedModel],
        }),
      });
      const persistedInstalling = yield* readProviderStatusCache(filePath);
      assert.strictEqual(persistedInstalling?.installState, undefined);
      assert.deepStrictEqual(persistedInstalling?.models, [probedModel]);

      const readyState = {
        phase: "ready",
        startedAt: "2026-04-11T00:00:00.000Z",
        finishedAt: "2026-04-11T00:00:40.000Z",
        packageId: "@demo/acp-agent",
      } as const;
      yield* writeProviderStatusCache({
        filePath,
        provider: makeProvider(acpDriver, {
          instanceId,
          installState: readyState,
          models: [probedModel],
        }),
      });
      const persistedReady = yield* readProviderStatusCache(filePath);
      assert.deepStrictEqual(persistedReady?.installState, readyState);
    }),
  );
});
