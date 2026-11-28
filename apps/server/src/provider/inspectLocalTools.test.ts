import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@coop-code/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProcessRunner from "../processRunner.ts";
import { geminiShimEntry, inspectLocalTools } from "./inspectLocalTools.ts";

it("recognizes literal Gemini CLI entry points in pnpm launchers", () => {
  expect(
    geminiShimEntry(
      '"%_prog%" "%~dp0\\store\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*',
    ),
  ).toBe("store\\node_modules\\@google\\gemini-cli\\dist\\index.js");
  expect(
    geminiShimEntry('node "%dp0%\\..\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*'),
  ).toBeUndefined();
  expect(geminiShimEntry("call other.cmd %*")).toBeUndefined();
});

it.effect("lists the packaged Claude desktop app separately from the runnable CLI", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const bin = path.join(home, ".local", "bin");
    yield* fs.makeDirectory(bin, { recursive: true });
    const cli = path.join(bin, "claude.exe");
    yield* fs.writeFileString(cli, "");
    const desktop = path.join(
      home,
      "WindowsApps",
      "Claude_1.2.3_x64__pzs8sxrjxfjjc",
      "app",
      "Claude.exe",
    );
    const result = yield* inspectLocalTools.pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, { LOCALAPPDATA: home, PATH: "" }),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: () =>
          Effect.succeed({
            stdout: desktop + "\r\n",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          }),
      }),
    );
    expect(result.localTools).toEqual([
      { kind: "claude-cli", executable: cli, launchPath: cli },
      { kind: "claude-desktop", executable: desktop },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reuses the MSIX probe only within its profile and TTL", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const path = yield* Path.Path;
    const other = path.join(root, "other");
    const alias = path.join(other, "Microsoft", "WindowsApps", "Claude.exe");
    yield* fs.makeDirectory(path.dirname(alias), { recursive: true });
    let probes = 0;
    const profile = (local: string) =>
      inspectLocalTools.pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(HostProcess.HomeDirectory, root),
        Effect.provideService(HostProcess.Environment, { LOCALAPPDATA: local, PATH: "" }),
      );
    const probe = {
      run: () =>
        Effect.sync(() => {
          probes += 1;
          return {
            stdout: "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }),
    };
    yield* Effect.gen(function* () {
      yield* profile(root);
      yield* profile(root);
      expect(probes).toBe(1);
      yield* profile(other);
      expect(probes).toBe(2);
      yield* fs.writeFileString(alias, "");
      expect((yield* profile(other)).localTools).toEqual([
        { kind: "claude-desktop", executable: alias, launchPath: alias },
      ]);
      expect(probes).toBe(2);
      yield* TestClock.adjust("5 minutes");
      yield* profile(root);
      expect(probes).toBe(3);
    }).pipe(Effect.provideService(ProcessRunner.ProcessRunner, probe));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
