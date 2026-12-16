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
      // The threshold must be strictly below the window.
      yield* store.recordAutoCompaction({
        driver: antigravityDriver,
        instanceId: antigravityInstance,
        modelId: "gemini-4-carbon",
        beforeTokenCount: 1_000_000,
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
          usedTokens: 550_000 + i,
          projectionScope: "run:thread",
        });
        assert.equal((yield* budget).autoCompactThreshold, 512_000);
      }
      for (const usedTokens of [537_600, 560_000, 580_000]) {
        yield* store.observeUsageWithoutCompaction({ ...key, usedTokens });
        assert.equal((yield* budget).autoCompactThreshold, 512_000);
      }
      yield* record;
      yield* store.observeUsageWithoutCompaction({
        ...key,
        projectionScope: "first",
        maxTokens: 1_048_576,
        usedTokens: 570_000,
      });
      yield* store.observeUsageWithoutCompaction({
        ...key,
        projectionScope: "first",
        usedTokens: 580_000,
      });
      assert.equal((yield* budget).autoCompactThreshold, 512_000);

      const other = { ...key, modelId: "gemini-4-carbon" };
      yield* store.recordAutoCompaction({ ...other, beforeTokenCount: 512_000 });
      yield* store.observeUsageWithoutCompaction({ ...other, usedTokens: 580_000 });
      yield* store.observeUsageWithoutCompaction({
        ...key,
        projectionScope: "second",
        maxTokens: 1_048_576,
        usedTokens: 570_000,
      });
      const healed = yield* budget;
      assert.isUndefined(healed.autoCompactThreshold);
      assert.isUndefined(healed.autoCompactThresholdSource);
      assert.equal(
        (yield* store.resolveEffectiveContextBudget(other)).autoCompactThreshold,
        512_000,
      );
    }).pipe(Effect.provide(ContextWindowCalibration.layerMemory)),
  );

  it.effect("normalizes model ids, isolates window sizes and resets every matching bucket", () =>
    Effect.gen(function* () {
      const store = yield* ContextWindowCalibration.makeMemory;
      const key = { driver: claudeDriver, instanceId: claudeInstanceA, modelId: "opus" };
      for (const [maxTokens, beforeTokenCount] of [
        [200_000, 160_000],
        [2_000_000, 200_000],
      ] as const) {
        yield* store.recordAutoCompaction({
          ...key,
          modelId: " OpUs ",
          maxTokens,
          beforeTokenCount,
        });
        const budget = yield* store.resolveEffectiveContextBudget({
          ...key,
          reportedMaxTokens: maxTokens,
        });
        assert.equal(budget.autoCompactThreshold, beforeTokenCount);
      }
      for (const projectionScope of ["one", "two"]) {
        yield* store.observeUsageWithoutCompaction({
          ...key,
          projectionScope,
          maxTokens: 1_000_000,
          usedTokens: 230_000,
        });
      }
      assert.sameMembers(
        (yield* store.listObservedSummaries()).map((entry) => entry.maxTokens),
        [200_000, 2_000_000],
      );
      assert.equal(yield* store.reset({ instanceId: claudeInstanceA, modelId: " OPUS " }), 2);
      assert.isEmpty(yield* store.listObservedSummaries());
    }),
  );

  it.effect("ignores placeholders and samples exactly at the window boundary", () =>
    Effect.gen(function* () {
      const store = yield* ContextWindowCalibration.makeMemory;
      for (const modelId of ["", " Default ", "AUTO", "opus"]) {
        yield* store.recordAutoCompaction({
          driver: claudeDriver,
          instanceId: claudeInstanceA,
          modelId,
          beforeTokenCount: 32_000,
          maxTokens: modelId === "opus" ? 32_000 : 200_000,
        });
      }
      assert.isEmpty(yield* store.listObservedSummaries());
    }),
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

  it.effect("uses only current overrides and protocol reports ahead of observations", () =>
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

      // Tier 3: observed kicks in when no protocol or override threshold exists.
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

      for (const reportedSource of ["override", "config", "observed"] as const) {
        const budget = yield* store.resolveEffectiveContextBudget({
          driver: antigravityDriver,
          instanceId: antigravityInstance,
          modelId: "unknown-relay-model",
          reportedMaxTokens: 1_048_576,
          reportedThreshold: 600_000,
          reportedSource,
        });
        assert.equal(budget.autoCompactThreshold, 512_000);
        assert.equal(budget.autoCompactThresholdSource, "observed");
      }

      // Tier 2: protocol beats observed.
      assert.deepEqual(
        yield* store.resolveEffectiveContextBudget({
          driver: antigravityDriver,
          instanceId: antigravityInstance,
          modelId: "unknown-relay-model",
          reportedMaxTokens: 1_048_576,
          reportedThreshold: 600_000,
          reportedSource: "protocol",
        }),
        {
          maxTokens: 1_048_576,
          autoCompactThreshold: 600_000,
          autoCompactThresholdSource: "protocol",
        },
      );

      // Tier 1: user custom model override beats protocol.
      assert.deepEqual(
        yield* store.resolveEffectiveContextBudget({
          driver: antigravityDriver,
          instanceId: antigravityInstance,
          modelId: "unknown-relay-model",
          reportedMaxTokens: 1_048_576,
          reportedThreshold: 600_000,
          reportedSource: "protocol",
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

      const cached = JSON.parse(yield* fs.readFileString(cacheFile)) as { entries: unknown[] };
      cached.entries.push(
        { samples: "corrupt" },
        {
          driver: antigravityDriver,
          instanceId: antigravityInstance,
          modelId: "Gemini-4-Neon",
          samples: [32_000],
          updatedAt: "2026-01-01",
        },
      );
      yield* fs.writeFileString(cacheFile, JSON.stringify(cached));
      const reloaded = yield* ContextWindowCalibration.make;
      const legacy = yield* reloaded.resolveEffectiveContextBudget({
        driver: antigravityDriver,
        instanceId: antigravityInstance,
        modelId: "gemini-4-neon",
        reportedMaxTokens: 200_000,
      });
      assert.equal(legacy.autoCompactThreshold, 32_000);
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
