import * as HostProcess from "@coop-code/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";
import * as AsarSafeFileSystem from "../AsarSafeFileSystem.ts";
import * as SpawnWorker from "./SpawnWorker.ts";

const taskkill = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@coop-code/shared/windowsSystem", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@coop-code/shared/windowsSystem")>();
  return {
    ...mod,
    windowsSystem32Path: (env: NodeJS.ProcessEnv, exe: string) => {
      if (exe === "taskkill.exe") taskkill.calls++;
      return mod.windowsSystem32Path(env, exe);
    },
  };
});

const text = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(Stream.decodeText(), Stream.mkString);
const killPid = (pid: number) => {
  try {
    if (pid > 0) process.kill(pid, "SIGKILL");
  } catch {}
};
const readyArg = "process.stdout.write('r');process.stdin.resume()";
const awaitClosed = (onReady: (c: ReturnType<typeof SpawnWorker.spawnPiped>) => void) =>
  Effect.callback<void>((resume) => {
    const c = SpawnWorker.spawnPiped(process.execPath, ["-e", readyArg], {});
    c.stdout.once("data", () => onReady(c));
    c.once("close", () => resume(Effect.void));
  });

describe("SpawnWorker regressions", () => {
  it.live("drains output and finishes after 500ms when a Windows grandchild inherits stdio", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const script =
        "const fs=require('node:fs'),{spawn}=require('node:child_process');" +
        "const gc=spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{detached:true,stdio:'inherit'});" +
        "gc.unref();fs.writeSync(1,gc.pid+':tail-out');fs.writeSync(2,'tail-err');process.exit(0);";
      let pid = 0;
      try {
        const child = yield* spawner.spawn(ChildProcess.make(process.execPath, ["-e", script]));
        const [stdout, stderr, code] = yield* Effect.all(
          [text(child.stdout), text(child.stderr), child.exitCode],
          { concurrency: "unbounded" },
        );
        const [pidText, tail] = stdout.split(":");
        pid = Number(pidText);
        expect(Number.isInteger(pid) && pid > 0).toBe(true);
        expect([tail, stderr, code]).toEqual(["tail-out", "tail-err", 0]);
      } finally {
        killPid(pid);
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(SpawnWorker.layer.pipe(Layer.provide(NodeServices.layer))),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
  );

  it.live("supports killDirect and does not re-enter taskkill when taskkill times out", () =>
    Effect.gen(function* () {
      taskkill.calls = 0;
      try {
        yield* awaitClosed((child) => child.killDirect("SIGKILL"));
        expect(taskkill.calls).toBe(0);
        let fire: (() => void) | undefined;
        const realTimer = globalThis.setTimeout;
        // @effect-diagnostics-next-line globalTimers:off
        const pass = (fn: () => void, ms?: number) => realTimer(fn, ms);
        using _t = vi
          .spyOn(globalThis, "setTimeout")
          .mockImplementation(((fn: () => void, ms?: number) =>
            ms === 5_000 ? ((fire = fn), { unref() {} }) : pass(fn, ms)) as typeof setTimeout);
        yield* awaitClosed((child) => {
          child.kill("SIGTERM");
          fire?.();
        });
        expect([typeof fire, taskkill.calls]).toEqual(["function", 1]);
      } finally {
        SpawnWorker.closeSharedPool();
      }
    }),
  );

  it.effect("maps original-fs ENOTEMPTY errors to Busy in AsarSafeFileSystem.layer", () =>
    Effect.gen(function* () {
      const rm = vi.fn(() =>
        Promise.reject(Object.assign(new Error("busy"), { code: "ENOTEMPTY" })),
      );
      const orig = process.getBuiltinModule.bind(process);
      using _mod = vi
        .spyOn(process, "getBuiltinModule")
        .mockImplementation((id) =>
          id === "original-fs" ? ({ promises: { rm } } as never) : orig(id),
        );
      const base = Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({}));
      const fs = yield* FileSystem.FileSystem.pipe(
        Effect.provide(AsarSafeFileSystem.layer.pipe(Layer.provide(base))),
      );
      const error = yield* fs.remove("non-empty-dir", { recursive: true }).pipe(Effect.flip);
      expect(rm).toHaveBeenCalledWith("non-empty-dir", { recursive: true, force: false });
      expect(error.reason._tag).toBe("Busy");
    }),
  );
});
