import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { CodexSettings } from "@coop-code/contracts";
import { symlinksSupported } from "@coop-code/shared/testing/symlinks";
import {
  CodexShadowHomeEntryConflictError,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
} from "./CodexHomeLayout.ts";
import { SHADOW_MANIFEST_FILE } from "./shadowHomeSync.ts";

const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const makeTempDir = Effect.fn("CodexShadowHomeHardening.test.makeTempDir")(function* (
  prefix: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix });
});

const writeTextFile = Effect.fn("CodexShadowHomeHardening.test.writeTextFile")(function* (
  filePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fileSystem.writeFileString(filePath, contents);
});

const makeHomes = Effect.fn("CodexShadowHomeHardening.test.makeHomes")(function* () {
  const path = yield* Path.Path;
  const sharedHome = yield* makeTempDir("coop-codex-shared-");
  const shadowRoot = yield* makeTempDir("coop-codex-shadow-root-");
  return { sharedHome, shadowRoot, shadowHome: path.join(shadowRoot, "shadow") };
});

const layoutFor = (sharedHome: string, shadowHome: string) =>
  resolveCodexHomeLayout(decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }));

const isLink = Effect.fn("CodexShadowHomeHardening.test.isLink")(function* (linkPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const result = yield* fileSystem.readLink(linkPath).pipe(Effect.result);
  return result._tag === "Success";
});

const manifestEntryNames = Effect.fn("CodexShadowHomeHardening.test.manifestEntryNames")(function* (
  shadowHome: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifestPath = path.join(shadowHome, SHADOW_MANIFEST_FILE);
  if (!(yield* fileSystem.exists(manifestPath))) return [];
  const manifest: { readonly entries?: Record<string, unknown> } = JSON.parse(
    yield* fileSystem.readFileString(manifestPath),
  );
  return Object.keys(manifest.entries ?? {});
});

const sqliteSidecars = ["goals_1.sqlite-shm", "goals_1.sqlite-wal"];

it.layer(NodeServices.layer)("CodexShadowHomeHardening", (it) => {
  it.effect("syncs a sanitized private config only when the shared input changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { sharedHome, shadowHome } = yield* makeHomes();
      const layout = yield* layoutFor(sharedHome, shadowHome);
      const source = path.join(sharedHome, "config.toml");
      const copy = path.join(shadowHome, "config.toml");
      const settings = [
        'openai_base_url = "proxy"',
        'model_provider = "bridge"',
        'model_catalog_json = "catalog"',
        "model_context_window = 1024",
        'experimental_realtime_webrtc_call_base_url = "bridge"',
      ];
      const keep =
        [
          "[projects.demo]",
          'trust_level = "trusted"',
          "[mcp_servers.demo]",
          'command = "demo"',
          "[[skills.config]]",
          "enabled = true",
          "[plugins.demo]",
          "enabled = true",
          "[marketplaces.demo]",
          'source = "local"',
        ].join("\n") + "\n";
      const original = [
        ...settings,
        "[[hooks.Interrupt]]",
        'command = "interrupt"',
        '[hooks.state."bridge"]',
        "enabled = true",
        keep,
      ].join("\n");
      yield* writeTextFile(source, original);
      yield* fs.makeDirectory(shadowHome, { recursive: true });
      if (symlinksSupported) yield* fs.symlink(source, copy);
      yield* materializeCodexShadowHome(layout);
      expect(yield* fs.readFileString(copy)).toBe(keep);
      expect(yield* isLink(copy)).toBe(false);
      expect(yield* fs.readFileString(source)).toBe(original);
      yield* fs.utimes(copy, 1, 1);
      const mtime = (yield* fs.stat(copy)).mtime;
      yield* materializeCodexShadowHome(layout);
      expect((yield* fs.stat(copy)).mtime).toEqual(mtime);
      yield* writeTextFile(source, keep + "# changed\n");
      yield* materializeCodexShadowHome(layout);
      expect(yield* fs.readFileString(copy)).toBe(keep + "# changed\n");
      yield* fs.remove(source);
      yield* materializeCodexShadowHome(layout);
      expect(yield* fs.exists(copy)).toBe(false);
    }),
  );

  describe("local sqlite databases", () => {
    it.effect.skipIf(!symlinksSupported)(
      "keeps an existing real sqlite sidecar in the shadow home instead of linking it",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome } = yield* makeHomes();
          for (const name of ["goals_1.sqlite", ...sqliteSidecars]) {
            yield* writeTextFile(path.join(sharedHome, name), `shared ${name}`);
          }
          for (const name of sqliteSidecars) {
            yield* writeTextFile(path.join(shadowHome, name), `shadow ${name}`);
          }

          yield* materializeCodexShadowHome(yield* layoutFor(sharedHome, shadowHome));

          for (const name of ["goals_1.sqlite", ...sqliteSidecars]) {
            expect(yield* isLink(path.join(shadowHome, name))).toBe(false);
            expect(yield* fileSystem.readFileString(path.join(sharedHome, name))).toBe(
              `shared ${name}`,
            );
          }
          expect(yield* isLink(path.join(shadowHome, "sessions"))).toBe(true);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "heals a shadow sqlite symlink into a seeded private copy",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome } = yield* makeHomes();
          const shadowDatabase = path.join(shadowHome, "goals_1.sqlite");
          yield* writeTextFile(path.join(sharedHome, "goals_1.sqlite"), "shared database");
          yield* writeTextFile(path.join(shadowHome, "goals_1.sqlite-shm"), "stale shm");
          yield* fileSystem.symlink(path.join(sharedHome, "goals_1.sqlite"), shadowDatabase);
          const layout = yield* layoutFor(sharedHome, shadowHome);

          yield* materializeCodexShadowHome(layout);
          yield* materializeCodexShadowHome(layout);

          expect(yield* isLink(shadowDatabase)).toBe(false);
          expect(yield* fileSystem.readFileString(shadowDatabase)).toBe("shared database");
          expect(yield* fileSystem.exists(path.join(shadowHome, "goals_1.sqlite-shm"))).toBe(false);
          expect(yield* fileSystem.readFileString(path.join(sharedHome, "goals_1.sqlite"))).toBe(
            "shared database",
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)("tolerates a busy shadow sqlite file while healing", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { sharedHome, shadowHome } = yield* makeHomes();
        const shadowDatabase = path.join(shadowHome, "goals_1.sqlite");
        yield* writeTextFile(path.join(sharedHome, "goals_1.sqlite"), "shared database");
        yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
        yield* fileSystem.symlink(path.join(sharedHome, "goals_1.sqlite"), shadowDatabase);
        const busyFileSystem: FileSystem.FileSystem = {
          ...fileSystem,
          remove: (target, options) =>
            path.resolve(target) === path.resolve(shadowDatabase)
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "Busy",
                    module: "FileSystem",
                    method: "remove",
                    pathOrDescriptor: target,
                    cause: Object.assign(new Error("EBUSY"), { code: "EBUSY" }),
                  }),
                )
              : fileSystem.remove(target, options),
        };

        const exit = yield* materializeCodexShadowHome(
          yield* layoutFor(sharedHome, shadowHome),
        ).pipe(Effect.provideService(FileSystem.FileSystem, busyFileSystem), Effect.exit);

        expect(Exit.isSuccess(exit)).toBe(true);
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "never links the shared database into any of several shadow homes",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const { sharedHome, shadowRoot } = yield* makeHomes();
          yield* writeTextFile(path.join(sharedHome, "goals_1.sqlite"), "shared database");
          const shadowHomes = [path.join(shadowRoot, "a"), path.join(shadowRoot, "b")];

          for (const shadowHome of shadowHomes) {
            yield* materializeCodexShadowHome(yield* layoutFor(sharedHome, shadowHome));
          }

          for (const shadowHome of shadowHomes) {
            expect(yield* isLink(path.join(shadowHome, "goals_1.sqlite"))).toBe(false);
            expect(yield* isLink(path.join(shadowHome, "sessions"))).toBe(true);
          }
        }),
    );
  });

  describe("file link fallback", () => {
    it.effect.skipIf(!symlinksSupported)(
      "mirrors shared files when file symlinks are not permitted",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome } = yield* makeHomes();
          const sharedAgents = path.join(sharedHome, "AGENTS.md");
          const shadowAgents = path.join(shadowHome, "AGENTS.md");
          const deniedFileSystem: FileSystem.FileSystem = {
            ...fileSystem,
            symlink: (target, link) =>
              fileSystem.stat(target).pipe(
                Effect.flatMap((info) =>
                  info.type === "Directory"
                    ? fileSystem.symlink(target, link)
                    : Effect.fail(
                        PlatformError.systemError({
                          _tag: "PermissionDenied",
                          module: "FileSystem",
                          method: "symlink",
                          pathOrDescriptor: link,
                          cause: Object.assign(new Error("EPERM"), { code: "EPERM" }),
                        }),
                      ),
                ),
              ),
          };
          const layout = yield* layoutFor(sharedHome, shadowHome);
          const materialize = materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, deniedFileSystem),
          );
          yield* writeTextFile(sharedAgents, "v1");

          yield* materialize;
          expect(yield* isLink(shadowAgents)).toBe(false);
          expect(yield* fileSystem.readFileString(shadowAgents)).toBe("v1");
          expect(yield* manifestEntryNames(shadowHome)).toContain("AGENTS.md");
          expect(yield* isLink(path.join(shadowHome, "sessions"))).toBe(true);

          yield* writeTextFile(sharedAgents, "version two");
          yield* materialize;
          expect(yield* fileSystem.readFileString(shadowAgents)).toBe("version two");

          yield* fileSystem.remove(sharedAgents);
          yield* materialize;
          expect(yield* fileSystem.exists(shadowAgents)).toBe(false);
          expect(yield* manifestEntryNames(shadowHome)).not.toContain("AGENTS.md");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "still rejects an unmanaged real file that shadows a shared entry",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const { sharedHome, shadowHome } = yield* makeHomes();
          const linkPath = path.join(shadowHome, "unmanaged.txt");
          yield* writeTextFile(path.join(sharedHome, "unmanaged.txt"), "shared");
          yield* writeTextFile(linkPath, "local");

          const error = yield* materializeCodexShadowHome(
            yield* layoutFor(sharedHome, shadowHome),
          ).pipe(Effect.flip);

          expect(error).toBeInstanceOf(CodexShadowHomeEntryConflictError);
          expect(error.message).toBe(
            `Cannot create Codex shadow home entry 'unmanaged.txt' because '${linkPath}' already exists and is not a symlink.`,
          );
        }),
    );
  });

  describe("transient entries", () => {
    it.effect.skipIf(!symlinksSupported)(
      "never links transient shared entries but links look-alike shared state",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome } = yield* makeHomes();
          const transientNames = ["LOCK", "x.pid", "a.tmp", "Thumbs.db"];
          for (const name of [...transientNames, "Cargo.lock"]) {
            yield* writeTextFile(path.join(sharedHome, name), name);
          }
          yield* fileSystem.makeDirectory(path.join(sharedHome, ".tmp"));

          yield* materializeCodexShadowHome(yield* layoutFor(sharedHome, shadowHome));

          for (const name of transientNames) {
            expect(yield* fileSystem.exists(path.join(shadowHome, name))).toBe(false);
          }
          expect(yield* isLink(path.join(shadowHome, "Cargo.lock"))).toBe(true);
          expect(yield* isLink(path.join(shadowHome, ".tmp"))).toBe(true);
        }),
    );
  });
});
