import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ContextWindowCalibration from "./ContextWindowCalibration.ts";

const antigravityDriver = ProviderDriverKind.make("antigravity");
const antigravityInstance = ProviderInstanceId.make("antigravity");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const claudeInstanceA = ProviderInstanceId.make("claude");
const claudeInstanceB = ProviderInstanceId.make("claude_proxy");

describe("ContextWindowCalibrationStore", () => {
  it.effect("records auto-compaction samples and computes rolling 5-sample median", () =>
    Effect.gen(function* () {
      const store = yield* ContextWindowCalibration.ContextWindowCalibrationStore;

      yield* store.recordAutoCompaction({
        driver: antigravityDriver,
        instanceId: antigravityInstance,
        modelId: "gemini-4-neon",
        beforeTokenCount: 512_000,
        maxTokens: 1_048_576,
        trigger: "auto",
        compactionItemId: "comp-1",
      });
      assert.deepEqual(
        yield* store.resolveEffectiveContextBudget({
          driver: antigravityDriver,
          instanceId: antigravityInstance,
          modelId: "gemini-4-neon",
          reportedMaxTokens: 1_048_576,
        }),
        {
          maxTokens: 1_048_576,
          autoCompactThreshold: 512_000,
          autoCompactThresholdSource: "observed",
        },
      );

      // Duplicate compaction item patch (e.g. afterTokenCount backfill) must not double-record.
      yield* store.recordAutoCompaction({
        driver: antigravityDriver,
        instanceId: antigravityInstance,
        modelId: "gemini-4-neon",
        beforeTokenCount: 512_000,
        maxTokens: 1_048_576,
        trigger: "auto",
        compactionItemId: "comp-1",
      });

      for (const [idx, count] of [500_000, 524_288, 600_000, 530_000, 540_000].entries()) {
        yield* store.recordAutoCompaction({
          driver: antigravityDriver,
          instanceId: antigravityInstance,
          modelId: "gemini-4-neon",
          beforeTokenCount: count,
          maxTokens: 1_048_576,
          trigger: "auto",
          compactionItemId: `comp-${idx + 2}`,
        });
      }
      // Latest 5 samples: [500_000, 524_288, 600_000, 530_000, 540_000] -> sorted median = 530_000.
      const resolved = yield* store.resolveEffectiveContextBudget({
        driver: antigravityDriver,
        instanceId: antigravityInstance,
        modelId: "gemini-4-neon",
        reportedMaxTokens: 1_048_576,
      });
      assert.equal(resolved.autoCompactThreshold, 530_000);
      assert.equal(resolved.autoCompactThresholdSource, "observed");
    }).pipe(Effect.provide(ContextWindowCalibration.layerMemory)),
  );

  it.effect("rejects manual compactions and out-of-range low or overflow samples", () =>
    Effect.gen(function* () {
      const store = yield* ContextWindowCalibration.ContextWindowCalibrationStore;

      // Manual /compact must never pollute calibration.
      yield* store.recordAutoCompaction({
        driver: antigravityDriver,
        instanceId: antigravityInstance,
        modelId: "gemini-4-carbon",
        beforeTokenCount: 500_000,
        maxTokens: 1_048_576,
        trigger: "manual",
      });
      // Below 32K floor when maxTokens is unknown.
      yield* store.recordAutoCompaction({
        driver: antigravityDriver,
        instanceId: antigravityInstance,
        modelId: "gemini-4-carbon",
        beforeTokenCount: 25_000,
        trigger: "auto",
      });
      // Above 32K but below 20% of 1,000,000 (200,000).
      yield* store.recordAutoCompaction({
        driver: antigravityDriver,
        instanceId: antigravityInstance,
        modelId: "gemini-4-carbon",
        beforeTokenCount: 150_000,
        maxTokens: 1_000_000,
        trigger: "auto",
      });
      // Above maxTokens.
      yield* store.recordAutoCompaction({
        driver: antigravityDriver,
        instanceId: antigravityInstance,
        modelId: "gemini-4-carbon",
        beforeTokenCount: 1_200_000,
        maxTokens: 1_000_000,
        trigger: "auto",
      });
      const resolved = yield* store.resolveEffectiveContextBudget({
        driver: antigravityDriver,
        instanceId: antigravityInstance,
        modelId: "gemini-4-carbon",
        reportedMaxTokens: 1_000_000,
      });
      assert.isUndefined(resolved.autoCompactThreshold);
      assert.isUndefined(resolved.autoCompactThresholdSource);
    }).pipe(Effect.provide(ContextWindowCalibration.layerMemory)),
  );

  it.effect("clears calibration only after two distinct consecutive overshoots per key", () =>
    Effect.gen(function* () {
      const store = yield* ContextWindowCalibration.ContextWindowCalibrationStore;
      const key = {
        driver: antigravityDriver,
        instanceId: antigravityInstance,
        modelId: "gemini-4-neon",
      };
      const record = store.recordAutoCompaction({ ...key, beforeTokenCount: 512_000 });
      const budget = store.resolveEffectiveContextBudget(key);
      yield* record;
      for (let i = 0; i < 3; i++) {
        yield* store.observeUsageWithoutCompaction({
          ...key,
          usedTokens: 550_000,
          projectionScope: "run:thread",
        });
        assert.equal((yield* budget).autoCompactThreshold, 512_000);
      }
      for (const usedTokens of [537_600, 560_000]) {
        yield* store.observeUsageWithoutCompaction({ ...key, usedTokens });
        assert.equal((yield* budget).autoCompactThreshold, 512_000);
      }
      yield* record;
      yield* store.observeUsageWithoutCompaction({ ...key, usedTokens: 570_000 });
      assert.equal((yield* budget).autoCompactThreshold, 512_000);

      const other = { ...key, modelId: "gemini-4-carbon" };
      yield* store.recordAutoCompaction({ ...other, beforeTokenCount: 512_000 });
      yield* store.observeUsageWithoutCompaction({ ...other, usedTokens: 580_000 });
      yield* store.observeUsageWithoutCompaction({ ...key, usedTokens: 570_000 });
      const healed = yield* budget;
      assert.isUndefined(healed.autoCompactThreshold);
      assert.isUndefined(healed.autoCompactThresholdSource);
      assert.equal(
        (yield* store.resolveEffectiveContextBudget(other)).autoCompactThreshold,
        512_000,
      );
    }).pipe(Effect.provide(ContextWindowCalibration.layerMemory)),
  );

  it.effect("isolates calibration keys across [1m] suffixes and provider instances", () =>
    Effect.gen(function* () {
      const store = yield* ContextWindowCalibration.ContextWindowCalibrationStore;

      yield* store.recordAutoCompaction({
        driver: claudeDriver,
        instanceId: claudeInstanceA,
        modelId: "claude-opus-5-5",
        beforeTokenCount: 167_000,
        maxTokens: 200_000,
        trigger: "auto",
      });
      yield* store.recordAutoCompaction({
        driver: claudeDriver,
        instanceId: claudeInstanceA,
        modelId: "claude-opus-5-5[1m]",
        beforeTokenCount: 967_000,
        maxTokens: 1_000_000,
        trigger: "auto",
      });
      yield* store.recordAutoCompaction({
        driver: claudeDriver,
        instanceId: claudeInstanceB,
        modelId: "claude-opus-5-5[1m]",
        beforeTokenCount: 480_000,
        maxTokens: 1_000_000,
        trigger: "auto",
      });

      assert.equal(
        (yield* store.resolveEffectiveContextBudget({
          driver: claudeDriver,
          instanceId: claudeInstanceA,
          modelId: "claude-opus-5-5",
          reportedMaxTokens: 200_000,
        })).autoCompactThreshold,
        167_000,
      );
      assert.equal(
        (yield* store.resolveEffectiveContextBudget({
          driver: claudeDriver,
          instanceId: claudeInstanceA,
          modelId: "claude-opus-5-5[1m]",
          reportedMaxTokens: 1_000_000,
        })).autoCompactThreshold,
        967_000,
      );
      assert.equal(
        (yield* store.resolveEffectiveContextBudget({
          driver: claudeDriver,
          instanceId: claudeInstanceB,
          modelId: "claude-opus-5-5[1m]",
          reportedMaxTokens: 1_000_000,
        })).autoCompactThreshold,
        480_000,
      );
    }).pipe(Effect.provide(ContextWindowCalibration.layerMemory)),
  );

  it.effect(
    "enforces 4-tier priority (override > protocol/config > observed > blank) without clobbering",
    () =>
      Effect.gen(function* () {
        const store = yield* ContextWindowCalibration.ContextWindowCalibrationStore;

        // Tier 4: blank when neither protocol nor override provides values (never guesses 1M/200K).
        assert.deepEqual(
          yield* store.resolveEffectiveContextBudget({
            driver: antigravityDriver,
            instanceId: antigravityInstance,
            modelId: "unknown-relay-model",
          }),
          {
            maxTokens: null,
            autoCompactThreshold: undefined,
            autoCompactThresholdSource: undefined,
          },
        );

        // Tier 3: observed kicks in when no protocol/config or override threshold exists.
        yield* store.recordAutoCompaction({
          driver: antigravityDriver,
          instanceId: antigravityInstance,
          modelId: "unknown-relay-model",
          beforeTokenCount: 512_000,
          maxTokens: 1_048_576,
          trigger: "auto",
        });
        assert.deepEqual(
          yield* store.resolveEffectiveContextBudget({
            driver: antigravityDriver,
            instanceId: antigravityInstance,
            modelId: "unknown-relay-model",
            reportedMaxTokens: 1_048_576,
          }),
          {
            maxTokens: 1_048_576,
            autoCompactThreshold: 512_000,
            autoCompactThresholdSource: "observed",
          },
        );

        // Tier 2: protocol/config beats observed.
        assert.deepEqual(
          yield* store.resolveEffectiveContextBudget({
            driver: antigravityDriver,
            instanceId: antigravityInstance,
            modelId: "unknown-relay-model",
            reportedMaxTokens: 1_048_576,
            reportedThreshold: 600_000,
            reportedSource: "config",
          }),
          {
            maxTokens: 1_048_576,
            autoCompactThreshold: 600_000,
            autoCompactThresholdSource: "config",
          },
        );

        // Tier 1: user custom model override beats protocol/config and keeps independent fields separate.
        assert.deepEqual(
          yield* store.resolveEffectiveContextBudget({
            driver: antigravityDriver,
            instanceId: antigravityInstance,
            modelId: "unknown-relay-model",
            reportedMaxTokens: 1_048_576,
            reportedThreshold: 600_000,
            reportedSource: "config",
            customModelOverride: { autoCompactThreshold: 450_000 },
          }),
          {
            maxTokens: 1_048_576,
            autoCompactThreshold: 450_000,
            autoCompactThresholdSource: "override",
          },
        );
      }).pipe(Effect.provide(ContextWindowCalibration.layerMemory)),
  );

  it.effect("persists atomically to caches/contextWindowCalibration.json and reloads", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const writer = yield* ContextWindowCalibration.make;
      yield* writer.recordAutoCompaction({
        driver: antigravityDriver,
        instanceId: antigravityInstance,
        modelId: "gemini-4-neon",
        beforeTokenCount: 524_288,
        maxTokens: 1_048_576,
        trigger: "auto",
      });
      const cacheFile = path.join(
        config.providerStatusCacheDir,
        ContextWindowCalibration.CONTEXT_WINDOW_CALIBRATION_CACHE_FILE,
      );
      assert.isTrue(yield* fs.exists(cacheFile));

      const reloaded = yield* ContextWindowCalibration.make;
      const budget = yield* reloaded.resolveEffectiveContextBudget({
        driver: antigravityDriver,
        instanceId: antigravityInstance,
        modelId: "gemini-4-neon",
        reportedMaxTokens: 1_048_576,
      });
      assert.equal(budget.autoCompactThreshold, 524_288);
      assert.equal(budget.autoCompactThresholdSource, "observed");
    }).pipe(
      Effect.provide(
        Layer.provideMerge(
          ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "coop-ctx-cal-" }),
          NodeServices.layer,
        ),
      ),
    ),
  );
});
