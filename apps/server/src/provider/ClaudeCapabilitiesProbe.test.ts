// @effect-diagnostics nodeBuiltinImport:off - cleanup uses Node's retrying rm, which the FileSystem service does not expose.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings, type ServerProvider } from "@coop-code/contracts";
import { vi } from "vite-plus/test";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@coop-code/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SpawnWorker from "../process/SpawnWorker.ts";

import { BUNDLED_CLAUDE_MODEL_CATALOG, claudeReportedModels } from "./ClaudeModelCatalog.ts";
import {
  buildClaudeCapabilitiesProbeQueryOptions,
  probeClaudeCapabilities,
  probeClaudeWorkspaceSnapshot,
  spawnClaudeProbeThroughEnv,
} from "./ClaudeProvider.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const hostPath = process.env.PATH;

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

it("drops strict MCP mode, and only that, next to an administrator's managed-mcp.json", () => {
  const options = buildClaudeCapabilitiesProbeQueryOptions({
    executablePath: "/usr/bin/claude",
    abortController: new AbortController(),
    environment: { HOME: "/home/user" },
    cwd: undefined,
    managedMcpConfig: true,
    spawnVia: undefined,
  });

  // Claude exits before initializing when handed --strict-mcp-config here.
  assert.equal(options.strictMcpConfig, undefined);
  assert.deepEqual(options.mcpServers, {});
  assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
});

// A shell trampoline would not do: dash drops the exported function, and the launcher exits 127.
it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "starts a Bash launcher that calls an exported function in the probe's workspace",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
      yield* fileSystem.writeFileString(`${workspace}/claude`, '#!/bin/bash\ncoop_launch "$@"\n');
      yield* fileSystem.chmod(`${workspace}/claude`, 0o755);
      const child = spawnClaudeProbeThroughEnv({
        command: "claude",
        args: ["--probe"],
        cwd: workspace,
        env: { PATH: `.:${hostPath}`, "BASH_FUNC_coop_launch%%": '() { echo "$PWD $@"; }' },
        // @effect-diagnostics-next-line abortControllerInEffect:off - The launcher exits on its own.
        signal: new AbortController().signal,
      });
      assert.deepEqual(child.spawnargs.slice(0, 3), ["/usr/bin/env", "-C", workspace]);
      const output = yield* Effect.promise(() => child.stdout.setEncoding("utf8").toArray());
      assert.equal(output.join(""), `${workspace} --probe\n`);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reports a deleted worktree's scan as finished, not pending", () =>
  Effect.gen(function* () {
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({}),
      { skills: [], slashCommands: [] } as unknown as ServerProvider,
      "/nonexistent/coop-deleted-worktree",
      { HOME: "/nonexistent/coop-home" },
    );
    assert.strictEqual(snapshot.slashCommandsPending, false);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps the probe subprocess alive while gateway model discovery can finish", () =>
  Effect.gen(function* () {
    let abortSignal: AbortSignal | undefined;
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
      abortSignal = options?.abortController?.signal;
      return {
        initializationResult: async () => ({
          account: { email: "dev@example.com", subscriptionType: "pro", tokenSource: "oauth" },
          commands: [{ name: "review", description: "Review changes", argumentHint: "[path]" }],
          models: [{ value: "gateway/claude-relay", displayName: "Relay", description: "" }],
        }),
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () =>
          new Promise((_, reject) => reject(new Error("usage unavailable"))),
      } as ReturnType<typeof ClaudeSdk.query>;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const fileSystem = yield* FileSystem.FileSystem;
    const configDir = yield* fileSystem.makeTempDirectoryScoped();
    // Claude Code also reads these from settings.json, which is where gateway users set them.
    yield* fileSystem.writeFileString(
      `${configDir}/settings.json`,
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://gateway.example",
          CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
        },
      }),
    );
    const capabilities = yield* probeClaudeCapabilities(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      { PATH: (yield* HostProcess.Environment).PATH, CLAUDE_CONFIG_DIR: configDir },
    );
    assert.deepEqual(
      capabilities.models?.map((model) => model.value),
      ["gateway/claude-relay"],
    );
    assert.equal(abortSignal?.aborted, false);
    yield* TestClock.adjust("3 seconds");
    assert.equal(abortSignal?.aborted, true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("disables hooks, unsets FORCE_CODE_TERMINAL, and spawns off-thread with drained stderr on Windows", () => {
  const resume = vi.fn();
  const fakeChild = {
    stderr: { resume },
  } as unknown as ReturnType<typeof SpawnWorker.spawnPiped>;
  const spawnPiped = vi.spyOn(SpawnWorker, "spawnPiped").mockReturnValue(fakeChild);
  try {
    const options = buildClaudeCapabilitiesProbeQueryOptions({
      executablePath: "C:\\Tools\\claude.exe",
      abortController: new AbortController(),
      environment: { FORCE_CODE_TERMINAL: "1", PATH: "C:\\Tools" },
      cwd: "C:\\Work",
      managedMcpConfig: false,
      spawnVia: "launcher-thread",
    });

    assert.deepEqual(options.settings, { disableAllHooks: true });
    assert.equal("FORCE_CODE_TERMINAL" in (options.env ?? {}), true);
    assert.equal(options.env?.FORCE_CODE_TERMINAL, undefined);
    assert.equal(options.env?.CLAUDE_CODE_AUTO_CONNECT_IDE, "0");
    assert.equal(options.env?.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL, "1");
    assert.equal(typeof options.spawnClaudeCodeProcess, "function");

    const signal = new AbortController().signal;
    const spawned = options.spawnClaudeCodeProcess?.({
      command: "C:\\Tools\\claude.exe",
      args: ["--probe"],
      cwd: "C:\\Work",
      env: options.env ?? {},
      signal,
    });
    assert.equal(spawned, fakeChild);
    assert.equal(spawnPiped.mock.calls.length, 1);
    assert.deepEqual(spawnPiped.mock.calls[0]?.[2], {
      cwd: "C:\\Work",
      env: options.env ?? {},
      signal,
      windowsHide: true,
    });
    assert.equal(resume.mock.calls.length, 1);
  } finally {
    spawnPiped.mockRestore();
  }
});

it.effect("uses launcher-thread on win32 and ignores non-string argumentHint arrays", () =>
  Effect.gen(function* () {
    let capturedSpawn: unknown;
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
      capturedSpawn = options?.spawnClaudeCodeProcess;
      return {
        initializationResult: async () => ({
          account: { email: "dev@example.com", subscriptionType: "pro", tokenSource: "oauth" },
          commands: [
            {
              name: "review",
              description: "Review changes",
              argumentHint: ["a", "b"] as unknown as string,
            },
          ],
        }),
      } as ReturnType<typeof ClaudeSdk.query>;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));

    const capabilities = yield* probeClaudeCapabilities(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      { PATH: (yield* HostProcess.Environment).PATH },
    ).pipe(Effect.provideService(HostProcess.Platform, "win32"));

    assert.equal(typeof capturedSpawn, "function");
    assert.deepEqual(capabilities.slashCommands, [
      { name: "review", description: "Review changes" },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("preserves alias-to-third-party resolvedModel entries reported by the probe", () =>
  Effect.gen(function* () {
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(() => {
      return {
        initializationResult: async () => ({
          account: { email: "dev@example.com", subscriptionType: "pro", tokenSource: "oauth" },
          commands: [],
          models: [
            { value: "default", resolvedModel: "glm-5.4", displayName: "Default", description: "" },
            { value: "opus", resolvedModel: "glm-5.4", displayName: "Opus", description: "" },
            {
              value: "sonnet",
              resolvedModel: "deepseek-v4.1-flash[1m]",
              displayName: "DeepSeek V4.1 Flash",
              description: "",
            },
            { value: "haiku", resolvedModel: "minimax-m4", displayName: "Haiku", description: "" },
          ],
        }),
      } as unknown as ReturnType<typeof ClaudeSdk.query>;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));

    const capabilities = yield* probeClaudeCapabilities(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      { PATH: (yield* HostProcess.Environment).PATH },
    );
    const discovered = claudeReportedModels(
      BUNDLED_CLAUDE_MODEL_CATALOG,
      ["claude-opus-5.5"],
      capabilities.models,
    );
    assert.deepEqual(
      discovered.map((model) => [model.slug, model.name]),
      [
        ["glm-5.4", "glm-5.4"],
        ["deepseek-v4.1-flash[1m]", "DeepSeek V4.1 Flash"],
        ["minimax-m4", "minimax-m4"],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
