import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import {
  isLauncherExecutable,
  localBinaryFingerprint,
  makeLocalBinaryProbeCache,
} from "./localBinaryProbe.ts";

it.effect("identifies Windows shims, version managers, and POSIX shebang launchers", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();

    const volta = path.join(dir, "volta-shim.exe");
    yield* fs.writeFile(volta, new Uint8Array([0x4d, 0x5a, 0x00, 0x00]));
    assert.equal(
      yield* isLauncherExecutable({ realExecutablePath: volta, platform: "win32", fs, path }),
      true,
    );

    const mise = path.join(dir, "mise");
    yield* fs.writeFile(mise, new Uint8Array([0x7f, 0x45, 0x4c, 0x46]));
    assert.equal(
      yield* isLauncherExecutable({ realExecutablePath: mise, platform: "linux", fs, path }),
      true,
    );

    const shimExe = path.join(dir, "codex.exe");
    yield* fs.writeFile(shimExe, new Uint8Array([0x4d, 0x5a, 0x00, 0x00]));
    assert.equal(
      yield* isLauncherExecutable({ realExecutablePath: shimExe, platform: "win32", fs, path }),
      false,
    );
    yield* fs.writeFileString(path.join(dir, "codex.shim"), "path = C:\\codex.exe\n");
    assert.equal(
      yield* isLauncherExecutable({ realExecutablePath: shimExe, platform: "win32", fs, path }),
      true,
    );

    const bunxExe = path.join(dir, "tool.exe");
    yield* fs.writeFile(bunxExe, new Uint8Array([0x4d, 0x5a]));
    yield* fs.writeFileString(path.join(dir, "tool.bunx"), "shim");
    assert.equal(
      yield* isLauncherExecutable({ realExecutablePath: bunxExe, platform: "win32", fs, path }),
      true,
    );

    const script = path.join(dir, "tool-script");
    yield* fs.writeFileString(script, "#!/bin/sh\necho hi\n");
    assert.equal(
      yield* isLauncherExecutable({ realExecutablePath: script, platform: "linux", fs, path }),
      true,
    );

    const elf = path.join(dir, "tool-native");
    yield* fs.writeFile(elf, new Uint8Array([0x7f, 0x45, 0x4c, 0x46]));
    assert.equal(
      yield* isLauncherExecutable({ realExecutablePath: elf, platform: "linux", fs, path }),
      false,
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("persists successful native probes and retries failed probes after 60s", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const binary = path.join(dir, "codex");
    const probePath = path.join(dir, "caches", "codex-probe.json");
    yield* fs.writeFile(binary, new Uint8Array([0x7f, 0x45, 0x4c, 0x46]));
    const info = yield* fs.stat(binary);
    const fingerprint = localBinaryFingerprint({ realExecutablePath: binary, info });

    let runs = 0;
    const cache1 = makeLocalBinaryProbeCache({
      probePath,
      fs,
      path,
      shouldRetry: (v) => v === null,
    });

    const first = yield* cache1.probe({
      executablePath: binary,
      fingerprint,
      persists: true,
      run: Effect.sync(() => {
        runs += 1;
        return null;
      }),
    });
    assert.equal(first, null);
    assert.equal(runs, 1);
    assert.equal(yield* fs.exists(probePath), false);

    // Within 60s cooldown, cached null is returned without rerunning.
    yield* TestClock.adjust("30 seconds");
    const second = yield* cache1.probe({
      executablePath: binary,
      fingerprint,
      persists: true,
      run: Effect.sync(() => {
        runs += 1;
        return "0.166.0";
      }),
    });
    assert.equal(second, null);
    assert.equal(runs, 1);

    // After 60s cooldown, probe retries and persists on success.
    yield* TestClock.adjust("31 seconds");
    const third = yield* cache1.probe({
      executablePath: binary,
      fingerprint,
      persists: true,
      run: Effect.sync(() => {
        runs += 1;
        return "0.166.0";
      }),
    });
    assert.equal(third, "0.166.0");
    assert.equal(runs, 2);
    assert.equal(yield* fs.exists(probePath), true);

    // A fresh cache instance loads the persisted version without invoking run.
    const cache2 = makeLocalBinaryProbeCache({ probePath, fs, path });
    const reloaded = yield* cache2.probe({
      executablePath: binary,
      fingerprint,
      persists: true,
      run: Effect.sync(() => {
        runs += 1;
        return "9.9.9";
      }),
    });
    assert.equal(reloaded, "0.166.0");
    assert.equal(runs, 2);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("does not persist launcher probes and supports clear() invalidation", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const launcher = path.join(dir, "codex.cmd");
    const probePath = path.join(dir, "caches", "launcher-probe.json");
    yield* fs.writeFileString(launcher, "@echo off\r\n");

    let runs = 0;
    const cache = makeLocalBinaryProbeCache({ probePath, fs, path, launcherTtlMs: 300_000 });
    const run = Effect.sync(() => {
      runs += 1;
      return `0.1.${runs}`;
    });

    assert.equal(
      yield* cache.probe({ executablePath: launcher, fingerprint: "fp1", persists: false, run }),
      "0.1.1",
    );
    assert.equal(yield* fs.exists(probePath), false);

    yield* TestClock.adjust("4 minutes");
    assert.equal(
      yield* cache.probe({ executablePath: launcher, fingerprint: "fp1", persists: false, run }),
      "0.1.1",
    );
    assert.equal(runs, 1);

    yield* TestClock.adjust("2 minutes");
    assert.equal(
      yield* cache.probe({ executablePath: launcher, fingerprint: "fp1", persists: false, run }),
      "0.1.2",
    );
    assert.equal(runs, 2);

    cache.clear();
    assert.equal(
      yield* cache.probe({ executablePath: launcher, fingerprint: "fp1", persists: false, run }),
      "0.1.3",
    );
    assert.equal(runs, 3);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
