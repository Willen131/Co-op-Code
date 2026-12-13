import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@coop-code/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { prepareHome } from "./start-app.ts";

it.live("records editor arguments and refuses model calls using the host shims", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "coop-scenario-shims-" });
    const home = path.join(root, "with spaces");
    yield* prepareHome(home);
    const browserMarker = path.join(home, "tools/chrome-headless-shell/fixture-marker");
    yield* fs.writeFileString(browserMarker, "cached");
    yield* fs.writeFileString(path.join(home, "userdata/old-run"), "stale");
    yield* prepareHome(home);
    expect(yield* fs.readFileString(browserMarker)).toBe("cached");
    expect(yield* fs.exists(path.join(home, "userdata/old-run"))).toBe(false);
    const windows = yield* HostProcess.isWindows;
    const bin = path.join(home, "bin");
    const run = (name: string, args: string[]) =>
      spawner
        .spawn(
          windows
            ? ChildProcess.make("cmd.exe", ["/d", "/c", `.\\${name}.cmd`, ...args], { cwd: bin })
            : ChildProcess.make(path.join(bin, name), args, { cwd: bin }),
        )
        .pipe(Effect.flatMap((child) => child.exitCode));
    expect(Number(yield* run("cursor", ["--goto", "two words"]))).toBe(0);
    expect(
      (yield* fs.readFileString(path.join(home, "editor-args.txt"))).trim().split(/\r?\n/),
    ).toEqual(["--goto", "two words"]);
    expect(Number(yield* run("no-model", []))).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
