import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";

it.layer(NodeServices.layer)("ClaudeHome", (it) => {
  describe("Claude home resolution", () => {
    it.effect("resolves configured Claude HOME and stamps continuation/cache keys with it", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homePath = "~/.claude-work";
        const resolved = path.resolve(NodeOS.homedir(), ".claude-work");

        expect(yield* resolveClaudeHomePath({ homePath })).toBe(resolved);
        expect((yield* makeClaudeEnvironment({ homePath })).CLAUDE_CONFIG_DIR).toBe(resolved);
        expect(yield* makeClaudeContinuationGroupKey({ homePath })).toBe(`claude:home:${resolved}`);
        expect(yield* makeClaudeCapabilitiesCacheKey({ binaryPath: "claude", homePath })).toBe(
          `claude\0${resolved}\0\0missing\0missing\0missing`,
        );
      }),
    );

    it.effect("uses inherited CLAUDE_CONFIG_DIR when homePath is empty", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const inherited = path.resolve("/tmp/claude-inherited");
        const environment = { CLAUDE_CONFIG_DIR: inherited };

        expect(yield* resolveClaudeHomePath({ homePath: "" }, environment)).toBe(inherited);
        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" }, environment)).toBe(
          `claude:home:${inherited}`,
        );

        const explicit = path.resolve(NodeOS.homedir(), ".claude-work");
        expect(yield* resolveClaudeHomePath({ homePath: "~/.claude-work" }, environment)).toBe(
          explicit,
        );
      }),
    );

    it.effect("separates capability probes by cwd", () =>
      Effect.gen(function* () {
        const config = { binaryPath: "claude", homePath: "" };
        const first = yield* makeClaudeCapabilitiesCacheKey(config, "/repo-a");
        const second = yield* makeClaudeCapabilitiesCacheKey(config, "/repo-b");
        expect(first).not.toBe(second);
      }),
    );

    it.effect(
      "stamps capability cache keys with stable sentinels and busts on user or project settings changes",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const homeDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "coop-claude-home-",
          });
          const projectDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "coop-claude-project-",
          });
          const config = { binaryPath: "claude", homePath: "" };
          const env = { CLAUDE_CONFIG_DIR: homeDir };

          const missingWithoutCwd = yield* makeClaudeCapabilitiesCacheKey(config, undefined, env);
          expect(missingWithoutCwd).toBe(`claude\0${homeDir}\0\0missing\0missing\0missing`);
          expect(yield* makeClaudeCapabilitiesCacheKey(config, undefined, env)).toBe(
            missingWithoutCwd,
          );

          const initialWithCwd = yield* makeClaudeCapabilitiesCacheKey(config, projectDir, env);
          expect(initialWithCwd).toBe(
            `claude\0${homeDir}\0${projectDir}\0missing\0missing\0missing`,
          );

          const userSettingsPath = path.join(homeDir, "settings.json");
          yield* fileSystem.writeFileString(
            userSettingsPath,
            JSON.stringify({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-5.4" } }),
          );
          const afterUserCreate = yield* makeClaudeCapabilitiesCacheKey(config, projectDir, env);
          expect(afterUserCreate).not.toBe(initialWithCwd);

          yield* fileSystem.writeFileString(
            userSettingsPath,
            JSON.stringify({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "deepseek-v4.1-flash" } }),
          );
          const afterUserSizeChange = yield* makeClaudeCapabilitiesCacheKey(
            config,
            projectDir,
            env,
          );
          expect(afterUserSizeChange).not.toBe(afterUserCreate);

          const updatedMtime = DateTime.toDate(DateTime.makeUnsafe(1_700_000_000_000));
          yield* fileSystem.utimes(userSettingsPath, updatedMtime, updatedMtime);
          const afterUserMtimeChange = yield* makeClaudeCapabilitiesCacheKey(
            config,
            projectDir,
            env,
          );
          expect(afterUserMtimeChange).not.toBe(afterUserSizeChange);

          const projectClaudeDir = path.join(projectDir, ".claude");
          yield* fileSystem.makeDirectory(projectClaudeDir, { recursive: true });
          const projectSettingsPath = path.join(projectClaudeDir, "settings.json");
          yield* fileSystem.writeFileString(
            projectSettingsPath,
            JSON.stringify({ env: { ANTHROPIC_DEFAULT_SONNET_MODEL: "minimax-m4" } }),
          );
          const afterProjectCreate = yield* makeClaudeCapabilitiesCacheKey(config, projectDir, env);
          expect(afterProjectCreate).not.toBe(afterUserMtimeChange);

          const localSettingsPath = path.join(projectClaudeDir, "settings.local.json");
          yield* fileSystem.writeFileString(
            localSettingsPath,
            JSON.stringify({ env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: "qwen-3.5-coder" } }),
          );
          const afterLocalCreate = yield* makeClaudeCapabilitiesCacheKey(config, projectDir, env);
          expect(afterLocalCreate).not.toBe(afterProjectCreate);
        }),
    );
  });

  it.effect(
    "drops the launching Claude session and Electron's run-as-Node flag, and labels processes coop-code unless overridden",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "coop-claude-home-" });
        const host = {
          CLAUDE_CODE_ENTRYPOINT: "claude-desktop",
          CLAUDECODE: "1",
          CLAUDE_CODE_SESSION_ID: "host-session",
          CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/host-claude.sock",
          CLAUDE_EFFORT: "high",
          ELECTRON_RUN_AS_NODE: "1",
          KEEP: "1",
        };
        const instance = [
          { name: "CLAUDE_CODE_ENTRYPOINT", value: "instance", sensitive: false },
          { name: "CLAUDE_EFFORT", value: "low", sensitive: false },
        ];

        expect(yield* mergeClaudeProcessEnvironment({ homePath }, undefined, host)).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "coop-code",
          KEEP: "1",
        });
        expect(yield* mergeClaudeProcessEnvironment({ homePath }, instance, host)).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "instance",
          CLAUDE_EFFORT: "low",
          KEEP: "1",
        });

        yield* fileSystem.writeFileString(
          path.join(homePath, "settings.json"),
          JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: "custom" } }),
        );
        expect(
          (yield* mergeClaudeProcessEnvironment({ homePath }, instance, host))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBe("custom");
      }),
  );
});
