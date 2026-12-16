import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@coop-code/contracts";
import * as HostProcess from "@coop-code/shared/HostProcess";
import { symlinksSupported } from "@coop-code/shared/testing/symlinks";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as ProviderSkillsService from "./ProviderSkillsService.ts";

const instanceId = ProviderInstanceId.make("codex");
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const dir = path.join(home, ".agents", "skills", "demo");
  const paused = path.join(home, ".agents", "skills", "paused", "SKILL.md");
  const skillPath = path.join(dir, "SKILL.md");
  const secret = path.join(home, "config.json");
  const workspaceFile = path.join(home, "builtin", "SKILL.md");
  yield* fs.makeDirectory(path.dirname(workspaceFile));
  yield* fs.writeFileString(workspaceFile, "# Builtin");
  const outside = path.join(home, "SKILL.md");
  yield* fs.writeFileString(outside, "private");
  yield* fs.writeFileString(outside + ".coop-disabled", "private");
  yield* fs.makeDirectory(path.join(dir, ".git"), { recursive: true });
  yield* fs.makeDirectory(path.dirname(paused), { recursive: true });
  yield* fs.writeFileString(skillPath, "---\ndescription: Demo\n---\n# Body");
  yield* fs.writeFileString(secret, "private");
  yield* fs.writeFileString(path.join(dir, "notes.txt"), "notes");
  yield* fs.writeFileString(path.join(dir, ".git", "config"), "private");
  yield* fs.writeFileString(paused + ".coop-disabled", "# Paused");
  const config = yield* Layer.build(ServerConfig.layerTest(home, home));
  const { stateDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(config));
  yield* fs.writeFileString(
    path.join(stateDir, "coop-managed-skills.json"),
    JSON.stringify({
      [paused]: { provider: "codex", skill: { name: "paused", scope: "user" } },
      [skillPath]: { skill: { name: "stale" } },
      [secret]: { skill: { name: "secret" } },
      [outside]: { skill: { name: "outside" } },
    }),
  );
  const provider: ServerProvider = {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    installed: true,
    enabled: true,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-25T00:00:00.000Z",
    models: [],
    slashCommands: [],
    version: "1",
    workspaceSnapshots: [
      {
        cwd: home,
        checkedAt: "2026-10-25T00:00:00.000Z",
        slashCommands: [],
        skills: [{ name: "builtin", path: workspaceFile, enabled: true, scope: "system" }],
      },
    ],
    skills: [
      {
        name: "demo",
        description: "Full",
        shortDescription: "Short",
        path: skillPath,
        enabled: true,
      },
    ],
  };
  const context = yield* Layer.build(
    ProviderSkillsService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([provider]),
          }),
          Layer.succeedContext(config),
          Layer.succeed(HostProcess.HomeDirectory, home),
        ),
      ),
    ),
  );
  const service = yield* ProviderSkillsService.ProviderSkillsService.pipe(Effect.provide(context));
  return {
    fs,
    path,
    dir,
    service,
    secret,
    paused,
    home,
    workspaceFile,
    outside,
    input: { instanceId, skillPath },
  };
});

it.layer(NodeServices.layer)("ProviderSkillsService", (it) => {
  it.effect("merges full machine metadata with disabled skills and reads both", () =>
    Effect.gen(function* () {
      const { service, paused, input, home, workspaceFile } = yield* fixture;
      expect((yield* service.list({ instanceId })).skills).toMatchObject([
        {
          name: "demo",
          description: "Full",
          shortDescription: "Short",
          enabled: true,
          canToggle: true,
          updatedAtMs: expect.any(Number),
        },
        { name: "paused", enabled: false, manageable: true },
      ]);
      expect(yield* service.detail(input)).toMatchObject({
        bodyMarkdown: "# Body",
        bundledFiles: ["notes.txt"],
      });
      expect(yield* service.detail({ ...input, skillPath: paused })).toMatchObject({
        enabled: false,
        rawContent: "# Paused",
      });
      expect((yield* service.list({ instanceId, cwd: home })).skills).toMatchObject([
        { name: "builtin", manageable: false, canToggle: false },
        { name: "paused", enabled: false },
      ]);
      const scoped = { instanceId, cwd: home, skillPath: workspaceFile };
      expect((yield* service.detail(scoped)).rawContent).toBe("# Builtin");
      expect((yield* Effect.flip(service.detail({ ...scoped, cwd: home + "-other" }))).reason).toBe(
        "access_denied",
      );
      expect(yield* service.readBundledFile({ ...input, relativePath: "notes.txt" })).toEqual({
        relativePath: "notes.txt",
        content: "notes",
        truncated: false,
        byteLength: 5,
      });
    }),
  );

  it.effect("denies unregistered paths, traversal, protected directories and invalid content", () =>
    Effect.gen(function* () {
      const { service, secret, input, fs, dir, path, outside } = yield* fixture;
      expect((yield* Effect.flip(service.detail({ ...input, skillPath: outside }))).reason).toBe(
        "access_denied",
      );
      expect(
        (yield* Effect.flip(service.detail({ ...input, skillPath: dir + "/../demo/SKILL.md" })))
          .reason,
      ).toBe("access_denied");
      expect((yield* Effect.flip(service.detail({ ...input, skillPath: secret }))).reason).toBe(
        "access_denied",
      );
      expect(
        (yield* Effect.flip(
          service.detail({ ...input, instanceId: ProviderInstanceId.make("other") }),
        )).reason,
      ).toBe("access_denied");
      for (const relativePath of [
        "SKILL.md",
        "skill.md.coop-disabled",
        "../config.json",
        "..\\config.json",
        "/root",
        "C:\\data",
        "\\\\host\\share",
        ".git/config",
        "node_modules/x",
        "a\0b",
      ]) {
        expect(
          (yield* Effect.flip(service.readBundledFile({ ...input, relativePath }))).reason,
        ).toBe("invalid_path");
      }
      for (const [reason, content] of [
        ["too_large", new Uint8Array(262145)],
        ["binary_file", new TextEncoder().encode("a\0b")],
        ["binary_file", new Uint8Array([0xff, 0xfe, 0x80, 0x81])],
      ] as const) {
        yield* fs.writeFile(path.join(dir, "notes.txt"), content);
        expect(
          (yield* Effect.flip(service.readBundledFile({ ...input, relativePath: "notes.txt" })))
            .reason,
        ).toBe(reason);
        yield* fs.writeFile(input.skillPath, content);
        expect((yield* Effect.flip(service.detail(input))).reason).toBe(reason);
      }
    }),
  );

  it.effect("rejects skill and bundled file links escaping the registered directory", () =>
    Effect.gen(function* () {
      const { service, secret, input, fs, dir, path } = yield* fixture;
      if (!symlinksSupported) return;
      yield* fs.symlink(secret, path.join(dir, "alias"));
      yield* fs.symlink(path.dirname(secret), path.join(dir, "external"));
      expect((yield* service.detail(input)).bundledFiles).toEqual(["notes.txt"]);
      expect(
        (yield* Effect.flip(
          service.readBundledFile({ ...input, relativePath: "external/config.json" }),
        )).reason,
      ).toBe("access_denied");
      expect(
        (yield* Effect.flip(service.readBundledFile({ ...input, relativePath: "alias" }))).reason,
      ).toBe("access_denied");
      yield* fs.remove(input.skillPath);
      yield* fs.symlink(secret, input.skillPath);
      expect((yield* Effect.flip(service.detail(input))).reason).toBe("access_denied");
    }),
  );
});
