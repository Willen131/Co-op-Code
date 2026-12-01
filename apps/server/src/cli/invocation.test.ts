import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@coop-code/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import packageJson from "../../package.json" with { type: "json" };
import { posixLauncherScript } from "../cloud/pinnedRuntime.ts";
import {
  resolveHostCliCommand,
  resolveRootCliCommand,
  resolveServerInstallation,
} from "./invocation.ts";

it.layer(NodeServices.layer)("root CLI commands", (it) => {
  const rootCommand = (input: {
    readonly node: string;
    readonly entry: string;
    readonly path?: string;
    readonly env?: Record<string, string>;
    readonly executable?: boolean;
    readonly args?: ReadonlyArray<string>;
  }) =>
    resolveRootCliCommand("browser setup", input.args).pipe(
      Effect.provideService(HostProcess.ExecutablePath, input.node),
      Effect.provideService(HostProcess.Arguments, [input.node, input.entry]),
      Effect.provideService(HostProcess.IsExecutable, input.executable ?? false),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { PATH: input.path ?? "", ...input.env }),
    );

  const pathWithCoop = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const bin = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(path.join(bin, "coop-code"), "#!/bin/sh\n", { mode: 0o755 });
    return bin;
  });

  it.effect("keeps a user-installed Node reachable when the command runs under sudo", () =>
    Effect.gen(function* () {
      const npx = "/home/theo/.npm/_npx/abc/node_modules/coop-code/dist/bin.mjs";
      expect(yield* rootCommand({ node: "/usr/bin/node", entry: npx })).toBe(
        "sudo npx coop-code browser setup",
      );
      expect(
        yield* rootCommand({ node: "/home/theo/.nvm/versions/node/v24/bin/node", entry: npx }),
      ).toBe('sudo env "PATH=$PATH" npx coop-code browser setup');
      expect(
        yield* rootCommand({
          node: "/home/theo/.local/node/bin/node",
          entry: "/home/theo/.local/lib/node_modules/coop-code/dist/bin.mjs",
          path: yield* pathWithCoop,
        }),
      ).toBe('sudo env "PATH=$PATH" coop-code browser setup');
    }),
  );

  it.effect("keeps the arguments, so root runs setup on the same Co-op Code home", () =>
    Effect.gen(function* () {
      const args = ["--base-dir", "/srv/coop-code home"];
      expect(
        yield* rootCommand({
          node: "/home/theo/.local/node/bin/node",
          entry: "/home/theo/.local/lib/node_modules/coop-code/dist/bin.mjs",
          path: yield* pathWithCoop,
          args,
        }),
      ).toBe(`sudo env "PATH=$PATH" coop-code browser setup --base-dir '/srv/coop-code home'`);
      expect(
        yield* rootCommand({
          node: "/opt/coop-code/coop-code",
          entry: "/opt/coop-code/coop-code",
          executable: true,
          args,
        }),
      ).toBe("sudo /opt/coop-code/coop-code browser setup --base-dir '/srv/coop-code home'");
    }),
  );

  it.effect("names this install's launcher when coop-code is not on PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const shim = path.join(home, ".local bin", "coop-code");
      yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
      yield* fs.writeFileString(shim, "#!/bin/sh\n", { mode: 0o755 });
      const desktop = {
        node: "/tmp/.mount_Coopabc/coop",
        entry: "/tmp/.mount_Coopabc/resources/app.asar/apps/server/dist/bin.mjs",
        env: { COOP_CODE_CLI_PATH: shim },
      };

      expect(yield* rootCommand(desktop)).toBe(`sudo '${shim}' browser setup`);

      // An unrelated `coop-code` on PATH, such as an older npm global, is another install's CLI.
      expect(yield* rootCommand({ ...desktop, path: yield* pathWithCoop })).toBe(
        `sudo '${shim}' browser setup`,
      );

      // The link the app installs onto PATH leads to its own launcher, so plain `coop-code` is right.
      const linked = yield* fs.makeTempDirectoryScoped();
      yield* fs.symlink(shim, path.join(linked, "coop-code"));
      expect(yield* rootCommand({ ...desktop, path: linked })).toBe(
        'sudo env "PATH=$PATH" coop-code browser setup',
      );

      expect(
        yield* rootCommand({
          node: "/opt/coop-code/coop-code",
          entry: "/opt/coop-code/coop-code",
          executable: true,
        }),
      ).toBe("sudo /opt/coop-code/coop-code browser setup");

      // A standalone executable started directly (systemd, no launcher) is still this install.
      expect(
        yield* rootCommand({
          node: "/opt/coop-code/coop-code",
          entry: "/opt/coop-code/coop-code",
          executable: true,
          path: yield* pathWithCoop,
        }),
      ).toBe("sudo /opt/coop-code/coop-code browser setup");

      // A global npm launcher runs the downloaded executable; PATH's `coop-code` is that launcher.
      const prefix = path.join(home, "npm");
      const npmLauncher = path.join(prefix, "lib/node_modules/coop-code/bin/coop-code.mjs");
      yield* fs.makeDirectory(path.dirname(npmLauncher), { recursive: true });
      yield* fs.makeDirectory(path.join(prefix, "bin"));
      yield* fs.writeFileString(npmLauncher, "", { mode: 0o755 });
      yield* fs.writeFileString(
        path.join(prefix, "lib/node_modules/coop-code/package.json"),
        `{"name":"coop-code","version":"${packageJson.version}"}`,
      );
      yield* fs.symlink(npmLauncher, path.join(prefix, "bin/coop-code"));
      expect(
        yield* rootCommand({
          node: "/home/theo/.coop-code/runtime/versions/1.0.0/coop-code",
          entry: "/home/theo/.coop-code/runtime/versions/1.0.0/coop-code",
          executable: true,
          path: path.join(prefix, "bin"),
          env: { COOP_CODE_NPM_LAUNCHER_PATH: npmLauncher },
        }),
      ).toBe('sudo env "PATH=$PATH" coop-code browser setup');

      expect(
        yield* rootCommand({ ...desktop, env: { COOP_CODE_CLI_PATH: path.join(home, "gone") } }),
      ).toBe('sudo env "PATH=$PATH" coop-code browser setup');
    }),
  );
});

it.layer(NodeServices.layer)("host CLI commands", (it) => {
  it.effect("renders a PowerShell command line on Windows", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const shim = path.join(home, "coop-code.cmd");
      yield* fs.writeFileString(shim, "@echo off\r\n");
      const hostCommand = (platform: NodeJS.Platform, env: Record<string, string>) =>
        resolveHostCliCommand("doctor", ["--base-dir", "C:\\Users\\Jane Doe\\.coop-code"]).pipe(
          Effect.provideService(
            HostProcess.ExecutablePath,
            "C:\\Program Files\\Co-op Code\\coop-code.exe",
          ),
          Effect.provideService(HostProcess.Arguments, [
            "C:\\Program Files\\Co-op Code\\coop-code.exe",
            "C:\\Program Files\\Co-op Code\\resources\\app.asar\\apps\\server\\dist\\bin.mjs",
          ]),
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provideService(HostProcess.Environment, { PATH: "", ...env }),
        );
      expect((yield* hostCommand("win32", { COOP_CODE_CLI_PATH: shim })).command).toBe(
        `& "${shim}" doctor "--base-dir" "C:\\Users\\Jane Doe\\.coop-code"`,
      );
      expect((yield* hostCommand("win32", {})).command).toBe(
        'coop-code doctor "--base-dir" "C:\\Users\\Jane Doe\\.coop-code"',
      );
      expect(
        (yield* resolveHostCliCommand("doctor", [
          "--base-dir",
          "C:\\Coop\\\u201CArchive\u201D",
        ]).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.Environment, { PATH: "" }),
          Effect.provideService(HostProcess.ExecutablePath, "C:\\coop-code.exe"),
          Effect.provideService(HostProcess.Arguments, ["C:\\coop-code.exe", "C:\\bin.mjs"]),
          Effect.provideService(HostProcess.IsExecutable, false),
        )).command,
      ).toBe('coop-code doctor "--base-dir" "C:\\Coop\\\u201C\u201CArchive\u201D\u201D"');
      expect((yield* hostCommand("linux", { COOP_CODE_CLI_PATH: shim })).command).toMatch(
        / doctor --base-dir 'C:\\Users\\Jane Doe\\\.coop-code'$/,
      );
    }),
  );
});

it.layer(NodeServices.layer)("manual server installation ownership", (it) => {
  it.effect("recognizes runner caches for script packages and the npm launcher", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const executable = path.join(root, ".coop-code/runtime/versions/1.0.0/coop-code");
      yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
      yield* fs.writeFileString(executable, "");
      for (const [relative, kind] of [
        ["npm/_npx/hash/node_modules/coop-code/dist/bin.mjs", "npx"],
        ["npm/_npx/hash/node_modules/coop-code/bin/coop-code.mjs", "npx"],
        ["pnpm/dlx/hash/node_modules/coop-code/dist/bin.mjs", "pnpm-dlx"],
        [".bun/install/cache/coop-code/dist/bin.mjs", "bunx"],
      ] as const) {
        const entry = path.join(root, relative);
        yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
        yield* fs.writeFileString(entry, "");
        yield* fs.writeFileString(
          path.join(path.dirname(entry), "../package.json"),
          `{"name":"coop-code","version":"${packageJson.version}","bin":{"coop-code":"./bin/coop-code.mjs"}}`,
        );
        const launchedBy = entry.endsWith("coop-code.mjs");
        const installation = yield* resolveServerInstallation.pipe(
          Effect.provideService(HostProcess.Arguments, [launchedBy ? executable : "node", entry]),
          Effect.provideService(HostProcess.ExecutablePath, executable),
          Effect.provideService(HostProcess.IsExecutable, launchedBy),
          Effect.provideService(
            HostProcess.Environment,
            launchedBy ? { COOP_CODE_NPM_LAUNCHER_PATH: entry } : {},
          ),
        );
        expect(installation).toEqual({ kind });
      }
    }),
  );

  it.effect("requires the npm prefix's bin to point to the running package", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const prefix = path.join(root, "bunx-tools");
      const packageRoot = path.join(prefix, "lib/node_modules/coop-code");
      const entry = path.join(packageRoot, "dist/bin.mjs");
      const globalBin = path.join(prefix, "bin/coop-code");
      yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
      yield* fs.makeDirectory(path.dirname(globalBin), { recursive: true });
      yield* fs.writeFileString(entry, "");
      yield* fs.writeFileString(
        path.join(packageRoot, "package.json"),
        '{"name":"coop-code","version":"0.0.45","bin":{"coop-code":"./dist/bin.mjs"}}',
      );
      const resolve = resolveServerInstallation.pipe(
        Effect.provideService(HostProcess.Arguments, ["node", entry]),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provideService(HostProcess.Platform, "linux"),
      );
      expect(yield* resolve).toBeNull();
      yield* fs.symlink(entry, globalBin);
      expect(yield* resolve).toEqual({
        kind: "npm-global",
        prefix: prefix.replaceAll(path.sep, "/"),
      });
      yield* fs.remove(globalBin);
      yield* fs.writeFileString(globalBin, "an unrelated coop-code command");
      expect(yield* resolve).toBeNull();
      expect(yield* resolve.pipe(Effect.provideService(HostProcess.Platform, "win32"))).toBeNull();
      const windowsPrefix = path.join(root, "AppData/Roaming/npm");
      const windowsEntry = path.join(windowsPrefix, "node_modules/coop-code/dist/bin.mjs");
      yield* fs.makeDirectory(path.dirname(windowsEntry), { recursive: true });
      yield* fs.writeFileString(windowsEntry, "");
      yield* fs.writeFileString(
        path.join(windowsPrefix, "coop-code.cmd"),
        '@echo off\r\nnode "%~dp0node_modules\\coop-code\\dist\\bin.mjs" %*',
      );
      expect(
        yield* resolveServerInstallation.pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.Arguments, ["node.exe", windowsEntry]),
          Effect.provideService(HostProcess.IsExecutable, false),
        ),
      ).toBeNull();
    }),
  );

  it.effect("proves the downloaded executable was started by a global npm launcher", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const prefix = path.join(root, "bunx-tools");
      const packageRoot = path.join(prefix, "lib/node_modules/coop-code");
      const launcher = path.join(packageRoot, "bin/coop-code.mjs");
      const executable = path.join(root, ".coop-code/runtime/versions/1.0.0/coop-code");
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
      yield* fs.makeDirectory(path.join(prefix, "bin"));
      yield* fs.writeFileString(launcher, "");
      yield* fs.writeFileString(executable, "");
      yield* fs.symlink(launcher, path.join(prefix, "bin/coop-code"));
      const resolve = resolveServerInstallation.pipe(
        Effect.provideService(HostProcess.ExecutablePath, executable),
        Effect.provideService(HostProcess.Arguments, [executable, executable]),
        Effect.provideService(HostProcess.IsExecutable, true),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, { COOP_CODE_NPM_LAUNCHER_PATH: launcher }),
      );
      for (const [version, expected] of [
        ["0.0.1", null],
        [packageJson.version, { kind: "npm-global", prefix: prefix.replaceAll(path.sep, "/") }],
      ] as const) {
        yield* fs.writeFileString(
          path.join(packageRoot, "package.json"),
          `{"name":"coop-code","version":"${version}","bin":{"coop-code":"./bin/coop-code.mjs"}}`,
        );
        expect(yield* resolve).toEqual(expected);
      }
    }),
  );

  it.effect("names the launcher that started a downloaded runtime", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      // The install script's launcher names ~/.coop-code, which here links to a home elsewhere.
      const executable = path.join(root, "data/coop-code/runtime/versions/1.0.0/coop-code");
      const launcher = path.join(root, "bin/coop-code");
      const copy = path.join(root, "bin/coop-copy");
      yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(executable, "", { mode: 0o755 });
      yield* fs.writeFileString(copy, "", { mode: 0o755 });
      yield* fs.symlink(path.join(root, "data/coop-code"), path.join(root, ".coop-code"));
      yield* fs.symlink(path.join(root, ".coop-code/runtime/versions/1.0.0/coop-code"), launcher);
      // Earlier PATH entries hold a directory and a non-executable file named coop-code.
      yield* fs.makeDirectory(path.join(root, "shadow-dir/coop-code"), { recursive: true });
      yield* fs.makeDirectory(path.join(root, "shadow-file"));
      yield* fs.writeFileString(path.join(root, "shadow-file/coop-code"), "");
      // This ownership rule is POSIX-only. Map its paths and executable bits onto real Windows files and symlinks.
      const windows = path.sep !== "/";
      const guest = (file: string) =>
        windows ? `/fixture/${path.relative(root, file).replaceAll(path.sep, "/")}` : file;
      const native = (file: string) => path.join(root, file.slice("/fixture".length));
      const executables = new Set([executable, copy, launcher]);
      const linuxFs = windows
        ? {
            ...fs,
            realPath: (file: string) => fs.realPath(native(file)).pipe(Effect.map(guest)),
            readLink: (file: string) => fs.readLink(native(file)).pipe(Effect.map(guest)),
            readFileString: (file: string) => fs.readFileString(native(file)),
            stat: (file: string) =>
              Effect.gen(function* () {
                const info = yield* fs.stat(native(file));
                const target = yield* fs.realPath(native(file));
                return executables.has(target) ? { ...info, mode: info.mode | 0o111 } : info;
              }),
          }
        : fs;
      const resolve = (invokedAs: string, PATH = "shadow-dir:shadow-file:bin") =>
        resolveServerInstallation.pipe(
          Effect.provideService(HostProcess.ExecutablePath, guest(executable)),
          Effect.provideService(HostProcess.IsExecutable, true),
          Effect.provideService(HostProcess.InvokedAs, invokedAs),
          Effect.provideService(HostProcess.WorkingDirectory, guest(root)),
          Effect.provideService(HostProcess.Environment, { PATH }),
          Effect.provideService(HostProcess.HomeDirectory, guest(root)),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(FileSystem.FileSystem, linuxFs),
          Effect.provide(NodePath.layerPosix),
        );
      const baseDir = guest(path.join(root, ".coop-code"));

      expect(yield* resolve("coop-code")).toEqual({
        kind: "coop-code-launcher",
        launcher: guest(launcher),
        baseDir,
      });
      expect(yield* resolve(guest(launcher))).toEqual({
        kind: "coop-code-launcher",
        launcher: guest(launcher),
        baseDir,
      });
      expect(yield* resolve(guest(executable))).toBeNull();
      expect(yield* resolve(guest(copy))).toBeNull();

      // The script launcher execs the runtime by absolute path, so argv0 names the runtime.
      yield* fs.remove(launcher);
      yield* fs.writeFileString(
        launcher,
        posixLauncherScript(guest(path.join(root, ".coop-code/runtime/versions/1.0.0/coop-code"))),
        { mode: 0o755 },
      );
      expect(yield* resolve(guest(executable), guest(path.join(root, "bin")))).toEqual({
        kind: "coop-code-launcher",
        launcher: guest(launcher),
        baseDir,
      });
    }),
  );

  it.effect("leaves local, standalone, missing and unreadable installs unknown", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      for (const relative of [
        "project/node_modules/coop-code/dist/bin.mjs",
        "project/apps/server/dist/bin.mjs",
        ".coop-code/runtime/0.0.45/coop-code",
        "missing/dist/bin.mjs",
      ]) {
        const entry = path.join(root, relative);
        if (!relative.startsWith("missing")) {
          yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
          yield* fs.writeFileString(entry, "");
        }
        expect(
          yield* resolveServerInstallation.pipe(
            Effect.provideService(HostProcess.Arguments, ["node", entry]),
            Effect.provideService(HostProcess.IsExecutable, false),
          ),
        ).toBeNull();
      }
    }),
  );
});
