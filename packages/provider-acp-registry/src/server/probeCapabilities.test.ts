import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@coop-code/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { AcpRegistrySettings } from "../settings.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import { retryWindowsFsOp } from "./fsRetry.ts";
import { modelCapabilitiesCacheKey, readModelCapabilitiesCache } from "./modelCapabilitiesCache.ts";
import { probeAcpRegistryConfiguration, probeReadyAgent } from "./probe.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
const instanceId = ProviderInstanceId.make("acpRegistry_probe_caps");
const nodeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const dualProtocolMockAgentSource = `
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const cfg = JSON.parse(readFileSync(process.argv[2], "utf8"));
const logPath = process.argv[3];
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const effortOptionFor = (modelId) => {
  const levels = cfg.effortsByModel[modelId];
  if (!levels) return [];
  return [{
    id: "effort",
    name: "Effort",
    category: "thought_level",
    type: "select",
    currentValue: levels[0],
    options: levels.map((value) => ({ value, name: value })),
  }];
};
const modelConfigOption = (currentModelId) => ({
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: currentModelId,
  options: cfg.models.map((value) => ({ value, name: value })),
});
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  appendFileSync(logPath, JSON.stringify({ method, params }) + "\\n");
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [], agentInfo: { name: "mock", version: cfg.version } } });
    return;
  }
  if (method === "session/new") {
    const first = cfg.models[0];
    if (cfg.protocol === "config_option") {
      send({ id, result: { sessionId: "s1", configOptions: [modelConfigOption(first), ...effortOptionFor(first)] } });
    } else {
      send({
        id,
        result: {
          sessionId: "s1",
          models: { currentModelId: first, availableModels: cfg.models.map((modelId) => ({ modelId, name: modelId })) },
          configOptions: effortOptionFor(first),
        },
      });
    }
    return;
  }
  const replyWithDelay = (fn) => setTimeout(fn, cfg.switchDelayMs || 0);
  if (method === "session/set_config_option") {
    replyWithDelay(() => send({ id, result: { configOptions: [modelConfigOption(params.value), ...effortOptionFor(params.value)] } }));
    return;
  }
  if (method === "session/set_model") {
    if (cfg.rejectSetModel) {
      send({ id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    replyWithDelay(() => {
      send({ id, result: {} });
      send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "config_option_update", configOptions: effortOptionFor(params.modelId) } } });
    });
    return;
  }
  if (method === "unstable_setSessionModel") {
    replyWithDelay(() => {
      send({ id, result: {} });
      send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "config_option_update", configOptions: effortOptionFor(params.modelId) } } });
    });
    return;
  }
  send({ id, result: {} });
});
`;

describe("fsRetry & model capabilities probing", () => {
  it.effect("retries EPERM/EBUSY/EACCES with exponential backoff", () =>
    Effect.gen(function* () {
      const codes = ["EPERM", "EBUSY", "EACCES"] as const;
      let attempts = 0;
      const fiber = yield* retryWindowsFsOp(
        Effect.suspend(() => {
          const code = codes[attempts];
          attempts += 1;
          return code === undefined ? Effect.succeed("ok") : Effect.fail({ code });
        }),
      ).pipe(Effect.forkScoped);

      yield* TestClock.adjust("100 millis");
      yield* TestClock.adjust("200 millis");
      yield* TestClock.adjust("400 millis");
      expect(yield* Fiber.join(fiber)).toBe("ok");
      expect(attempts).toBe(4);
    }).pipe(Effect.scoped),
  );

  it.live("decouples slow ensureInstalled from the shorter probeReadyAgent timeout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "acp-probe-decoupled-" });
      const agentPath = path.join(dir, "agent.mjs");
      const cfgPath = path.join(dir, "cfg.json");
      const logPath = path.join(dir, "requests.ndjson");
      yield* fs.writeFileString(agentPath, dualProtocolMockAgentSource);
      yield* fs.writeFileString(
        cfgPath,
        JSON.stringify({
          version: "1.0.0",
          protocol: "config_option",
          models: ["m-default", "m-second"],
          effortsByModel: { "m-default": ["low", "high"], "m-second": ["medium"] },
        }),
      );
      yield* fs.writeFileString(logPath, "");

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
        search: () => Effect.die("unused"),
        prepare: () => Effect.die("unused"),
        inspect: () => Effect.die("unused"),
        uninstallManagedBinary: () => Effect.die("unused"),
        resolve: () => Effect.die("should use ensureInstalled"),
        ensureInstalled: () =>
          Effect.scoped(
            spawner
              .spawn(
                ChildProcess.make(process.execPath, ["-e", "setTimeout(() => {}, 1800)"], {
                  windowsHide: true,
                }),
              )
              .pipe(Effect.flatMap((child) => child.exitCode)),
          ).pipe(
            Effect.orDie,
            Effect.as({
              agent: {
                id: "slow-agent",
                name: "Slow Agent",
                version: "1.0.0",
                description: "Slow install test",
                distribution: { npx: { package: "slow-agent@1.0.0" } },
              },
              distribution: "npx" as const,
              spawn: { command: process.execPath, args: [agentPath, cfgPath, logPath] },
            }),
          ),
      });

      // Install takes 1200ms while probe timeout is 1000ms; decoupled phases must succeed.
      const result = yield* probeAcpRegistryConfiguration({
        instanceId,
        settings: decodeSettings({ agentId: "slow-agent" }),
        cwd: dir,
        environment: { ...process.env, COOP_CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS: "1500" },
        cacheDir: dir,
      }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));

      expect(result.probe.ready).toBe(true);
      expect(result.probe.models.map((m) => m.id)).toEqual(["m-default", "m-second"]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.live(
    "probes uncached models via setConfigOption and unstable_setSessionModel then reuses version cache",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "acp-probe-dual-" });
        const agentPath = path.join(dir, "agent.mjs");
        const cfgPath = path.join(dir, "cfg.json");
        const logPath = path.join(dir, "requests.ndjson");
        yield* fs.writeFileString(agentPath, dualProtocolMockAgentSource);
        yield* fs.writeFileString(
          cfgPath,
          JSON.stringify({
            version: "2.0.0",
            protocol: "session_model",
            rejectSetModel: true,
            models: ["m-a", "m-b"],
            effortsByModel: { "m-a": ["low"], "m-b": ["medium", "high"] },
          }),
        );
        yield* fs.writeFileString(logPath, "");

        const resolved: AcpRegistrySupport.ResolvedAcpRegistryAgent = {
          agent: {
            id: "dual-agent",
            name: "Dual Agent",
            version: "2.0.0",
            description: "Dual protocol probe test",
            distribution: { npx: { package: "dual-agent@2.0.0" } },
          },
          distribution: "npx",
          spawn: { command: process.execPath, args: [agentPath, cfgPath, logPath] },
        };

        const first = yield* probeReadyAgent({
          instanceId,
          settings: decodeSettings({ agentId: "dual-agent" }),
          cwd: dir,
          environment: process.env,
          resolved,
          cacheDir: dir,
        });
        const modelB = first.probe.models.find((m) => m.id === "m-b");
        expect(modelB?.capabilitiesProbed).toBe(true);
        expect(modelB?.optionDescriptors?.[0]?.id).toBe("effort");

        const cache = yield* readModelCapabilitiesCache(dir);
        const keyB = modelCapabilitiesCacheKey({
          agentPackageOrId: "dual-agent",
          resolvedVersion: "2.0.0",
          modelId: "m-b",
        });
        expect(cache[keyB]?.capabilitiesProbed).toBe(true);

        const firstLog = yield* fs.readFileString(logPath);
        expect(firstLog).toContain("unstable_setSessionModel");

        // Second probe hits version-scoped disk cache without switching models.
        yield* fs.writeFileString(logPath, "");
        const second = yield* probeReadyAgent({
          instanceId,
          settings: decodeSettings({ agentId: "dual-agent" }),
          cwd: dir,
          environment: process.env,
          resolved,
          cacheDir: dir,
        });
        expect(second.probe.models.find((m) => m.id === "m-b")?.capabilitiesProbed).toBe(true);
        const secondLog = yield* fs.readFileString(logPath);
        expect(secondLog).not.toContain("unstable_setSessionModel");
        expect(secondLog).not.toContain("session/set_model");
      }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.live(
    "caps uncached probing at 8 models and degrades remaining models to capabilitiesProbed=false",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "acp-probe-cap-" });
        const agentPath = path.join(dir, "agent.mjs");
        const cfgPath = path.join(dir, "cfg.json");
        const logPath = path.join(dir, "requests.ndjson");
        const models = Array.from({ length: 11 }, (_, i) => `model-${i}`);
        const effortsByModel = Object.fromEntries(models.map((id) => [id, ["low", "high"]]));
        yield* fs.writeFileString(agentPath, dualProtocolMockAgentSource);
        yield* fs.writeFileString(
          cfgPath,
          JSON.stringify({ version: "3.0.0", protocol: "config_option", models, effortsByModel }),
        );
        yield* fs.writeFileString(logPath, "");

        const result = yield* probeReadyAgent({
          instanceId,
          settings: decodeSettings({ agentId: "many-models" }),
          cwd: dir,
          environment: process.env,
          resolved: {
            agent: {
              id: "many-models",
              name: "Many Models",
              version: "3.0.0",
              description: "8-model cap test",
              distribution: { npx: { package: "many-models@3.0.0" } },
            },
            distribution: "npx",
            spawn: { command: process.execPath, args: [agentPath, cfgPath, logPath] },
          },
          cacheDir: dir,
        });

        // Default model + 8 probed uncached models = 9 probed; models 9 and 10 stay unprobed.
        expect(result.probe.models.filter((m) => m.capabilitiesProbed === true)).toHaveLength(9);
        expect(result.probe.models[9]?.capabilitiesProbed).toBe(false);
        expect(result.probe.models[10]?.capabilitiesProbed).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.live("stops gracefully on wall-clock budget cap and persists already-probed models", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "acp-probe-budget-" });
      const agentPath = path.join(dir, "agent.mjs");
      const cfgPath = path.join(dir, "cfg.json");
      const logPath = path.join(dir, "requests.ndjson");
      const models = ["m0", "m1", "m2", "m3", "m4"];
      const effortsByModel = Object.fromEntries(models.map((id) => [id, ["medium"]]));
      yield* fs.writeFileString(agentPath, dualProtocolMockAgentSource);
      yield* fs.writeFileString(
        cfgPath,
        JSON.stringify({
          version: "4.0.0",
          protocol: "config_option",
          switchDelayMs: 250,
          models,
          effortsByModel,
        }),
      );
      yield* fs.writeFileString(logPath, "");

      const result = yield* probeReadyAgent({
        instanceId,
        settings: decodeSettings({ agentId: "budget-agent" }),
        cwd: dir,
        environment: { ...process.env, COOP_CODE_ACP_REGISTRY_MODEL_PROBE_BUDGET_MS: "400" },
        resolved: {
          agent: {
            id: "budget-agent",
            name: "Budget Agent",
            version: "4.0.0",
            description: "Budget cap test",
            distribution: { npx: { package: "budget-agent@4.0.0" } },
          },
          distribution: "npx",
          spawn: { command: process.execPath, args: [agentPath, cfgPath, logPath] },
        },
        cacheDir: dir,
      });

      const probedNonDefault = result.probe.models
        .slice(1)
        .filter((m) => m.capabilitiesProbed === true);
      const unprobedNonDefault = result.probe.models
        .slice(1)
        .filter((m) => m.capabilitiesProbed === false);
      expect(probedNonDefault.length).toBeGreaterThanOrEqual(1);
      expect(unprobedNonDefault.length).toBeGreaterThanOrEqual(1);

      const cache = yield* readModelCapabilitiesCache(dir);
      const firstProbedKey = modelCapabilitiesCacheKey({
        agentPackageOrId: "budget-agent",
        resolvedVersion: "4.0.0",
        modelId: probedNonDefault[0]!.id,
      });
      expect(cache[firstProbedKey]?.capabilitiesProbed).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
