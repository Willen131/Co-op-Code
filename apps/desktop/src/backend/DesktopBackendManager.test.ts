import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  SERVER_EXIT_CODE_MANAGED_POLICY,
  SERVER_EXIT_CODE_STATE_DIR_OWNED,
  DesktopBackendBootstrap,
  type DesktopBackendBootstrap as DesktopBackendBootstrapValue,
  DesktopTelemetryControlMessage,
} from "@coop-code/contracts";
import {
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@coop-code/shared/databaseMigrationLog";
import {
  DESKTOP_READINESS_CHALLENGE_PARAM,
  DESKTOP_READINESS_PROOF_PATH,
  desktopReadinessProof,
} from "@coop-code/shared/desktopReadinessProof";
import * as HostProcess from "@coop-code/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";

import * as DesktopBackendManager from "./DesktopBackendManager.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopBrowserHost from "../preview/DesktopBrowserHost.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";

const decodeDesktopBackendBootstrap = Schema.decodeEffect(
  Schema.fromJsonString(DesktopBackendBootstrap),
);
const encodeDesktopTelemetryControl = Schema.encodeSync(
  Schema.fromJsonString(DesktopTelemetryControlMessage),
);

const baseConfig: DesktopBackendManager.DesktopBackendStartConfig = {
  executablePath: "/electron",
  args: ["/server/bin.mjs", "--bootstrap-fd", "3"],
  entryPath: "/server/bin.mjs",
  cwd: "/server",
  env: { ELECTRON_RUN_AS_NODE: "1" },
  bootstrap: {
    mode: "desktop",
    noBrowser: true,
    port: 3773,
    coopHome: "/tmp/coop",
    host: "127.0.0.1",
    desktopBootstrapToken: "token",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
    desktopTelemetryFd: 4,
    desktopTelemetryControlFd: 5,
  },
  bootstrapDelivery: "fd3",
  extendEnv: true,
  httpBaseUrl: new URL("http://127.0.0.1:3773"),
  captureOutput: true,
  preflightFailure: Option.none(),
};

const configWithObservability: DesktopBackendBootstrapValue = {
  ...baseConfig.bootstrap,
  tailscaleServeEnabled: true,
  desktopTelemetryFd: 4,
  otlpTracesUrl: "http://127.0.0.1:4318/v1/traces",
};

function makeProcess(options?: {
  readonly stdout?: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly stderr?: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode, PlatformError.PlatformError>;
  readonly kill?: ChildProcessSpawner.ChildProcessHandle["kill"];
  readonly getOutputFd?: ChildProcessSpawner.ChildProcessHandle["getOutputFd"];
}): ChildProcessSpawner.ChildProcessHandle {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: options?.stdout ?? Stream.empty,
    stderr: options?.stderr ?? Stream.empty,
    all: Stream.merge(options?.stdout ?? Stream.empty, options?.stderr ?? Stream.empty),
    exitCode: options?.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(false),
    kill: options?.kill ?? (() => Effect.void),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: options?.getOutputFd ?? (() => Stream.empty),
    unref: Effect.succeed(Effect.void),
  });
}

function responseForRequest(
  request: HttpClientRequest.HttpClientRequest,
  status: number,
): HttpClientResponse.HttpClientResponse {
  return HttpClientResponse.fromWeb(request, new Response(null, { status }));
}

function layerHttpClient(
  handler: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse>,
) {
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => handler(request)),
  );
}

const layerHealthyHttpClient = layerHttpClient((request) =>
  Effect.succeed(responseForRequest(request, 200)),
);

function decodeBootstrap(raw: string) {
  return decodeDesktopBackendBootstrap(raw);
}

interface MakeInstanceInput {
  readonly wallClockNow?: () => number;
  readonly terminateProcessTree?: (pid: number) => Effect.Effect<void>;
  readonly spawnerLayer: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
  readonly httpClientLayer?: Layer.Layer<HttpClient.HttpClient>;
  readonly backendOutputLog?: Partial<DesktopObservability.DesktopBackendOutputLogShape>;
  readonly onReady?: Effect.Effect<void>;
  readonly onShutdown?: Effect.Effect<void>;
  readonly onStateDirOwned?: Effect.Effect<void>;
  readonly onStartupFailure?: (
    failure: DesktopBackendManager.BackendStartupFailure,
  ) => Effect.Effect<void>;
  readonly onPreflightFailed?: (
    failure: DesktopBackendManager.PreflightFailure,
  ) => Effect.Effect<boolean>;
  readonly config?: DesktopBackendManager.DesktopBackendStartConfig;
  readonly configResolve?: Effect.Effect<
    DesktopBackendManager.DesktopBackendStartConfig,
    PlatformError.PlatformError
  >;
  readonly desktopTelemetryStream?: Stream.Stream<Uint8Array>;
  readonly desktopTelemetryPublisher?: Partial<
    DesktopTelemetryPublisher.DesktopTelemetryPublisher["Service"]
  >;
  readonly pruneRuntimes?: (distro: string | null, runtimeId: string) => Effect.Effect<void>;
}

function makeTestInstance(input: MakeInstanceInput) {
  const stubLog: DesktopObservability.DesktopBackendOutputLogShape = {
    beginSession: () => Effect.void,
    writeOutputChunk: () => Effect.void,
    persistFailureSnapshot: () => Effect.void,
    persistFailure: () => Effect.void,
    discardSession: Effect.void,
    ...input.backendOutputLog,
  };
  const layerServices = Layer.mergeAll(
    FileSystem.layerNoop({
      exists: () => Effect.succeed(true),
    }),
    input.spawnerLayer,
    input.httpClientLayer ?? layerHealthyHttpClient,
    Layer.succeed(DesktopObservability.DesktopBackendOutputLogFactory, {
      forInstance: () => Effect.succeed(stubLog),
    } satisfies DesktopObservability.DesktopBackendOutputLogFactory["Service"]),
    Layer.succeed(DesktopTelemetryPublisher.DesktopTelemetryPublisher, {
      latest: Effect.succeedNone,
      changes: Stream.empty,
      encoded: input.desktopTelemetryStream ?? Stream.empty,
      handleControlForSource: () => Effect.void,
      removeControlSource: () => Effect.void,
      ...input.desktopTelemetryPublisher,
    }),
    DesktopBrowserHost.layer,
    DesktopWslEnvironment.layerTest(
      input.pruneRuntimes === undefined ? {} : { pruneRuntimes: input.pruneRuntimes },
    ),
  );

  const instance = DesktopBackendManager.makeBackendInstance({
    id: DesktopBackendManager.PRIMARY_INSTANCE_ID,
    label: Effect.succeed("Windows"),
    configResolve: input.configResolve ?? Effect.succeed(input.config ?? baseConfig),
    ...(input.wallClockNow ? { wallClockNow: input.wallClockNow } : {}),
    terminateProcessTree: input.terminateProcessTree ?? (() => Effect.void),
    ...(input.onReady ? { onReady: () => input.onReady! } : {}),
    ...(input.onShutdown ? { onShutdown: () => input.onShutdown! } : {}),
    ...(input.onStateDirOwned ? { onStateDirOwned: () => input.onStateDirOwned! } : {}),
    ...(input.onPreflightFailed ? { onPreflightFailed: input.onPreflightFailed } : {}),
    ...(input.onStartupFailure ? { onStartupFailure: input.onStartupFailure } : {}),
  });

  return instance.pipe(Effect.provide(layerServices));
}

const startWatchedBackend = Effect.fn("test.startWatchedBackend")(function* (
  respond: (attempt: number) => Effect.Effect<number>,
  options?: Pick<MakeInstanceInput, "wallClockNow" | "onShutdown">,
) {
  const requests: Array<number> = [];
  const events: Array<string> = [];
  const snapshots: Array<string> = [];
  const hangLogs: Array<Record<string, unknown>> = [];
  const logger = Logger.make(({ fiber, logLevel, message }) => {
    if (logLevel === "Error" && String(message).includes("hung")) {
      hangLogs.push(fiber.getRef(References.CurrentLogAnnotations));
    }
  });
  const ready = yield* Deferred.make<void>();
  const instance = yield* makeTestInstance({
    wallClockNow: () => 0,
    ...options,
    spawnerLayer: Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
          events.push("spawn");
          yield* Effect.addFinalizer(() => {
            events.push("close");
            return Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0));
          });
          return makeProcess({ exitCode: Deferred.await(exit) });
        }),
      ),
    ),
    onReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
    httpClientLayer: layerHttpClient((request) =>
      Effect.gen(function* () {
        assert.equal(new URL(request.url).pathname, "/.well-known/coop/environment");
        const attempt = requests.length;
        requests.push(yield* Clock.currentTimeMillis);
        return responseForRequest(request, attempt === 0 ? 200 : yield* respond(attempt));
      }),
    ),
    backendOutputLog: {
      persistFailure: () =>
        Effect.sync(() => {
          events.push("persist failure");
        }),
      persistFailureSnapshot: ({ details }) =>
        Effect.sync(() => {
          snapshots.push(details);
          events.push("snapshot");
        }),
    },
    terminateProcessTree: (pid) =>
      Effect.sync(() => {
        events.push(`kill ${pid}`);
      }),
  });
  yield* instance.start.pipe(Effect.provide(Logger.layer([logger])));
  yield* Deferred.await(ready);
  const restartScheduled = instance.bootstrapChanges!.pipe(
    Stream.filterEffect(() =>
      instance.snapshot.pipe(Effect.map((state) => state.restartScheduled)),
    ),
    Stream.runHead,
  );
  return { instance, requests, snapshots, events, hangLogs, restartScheduled };
});

describe("DesktopBackendManager", () => {
  it.effect("checks a healthy backend every 15s and stops the idle watchdog", () =>
    Effect.gen(function* () {
      const { instance, requests, events } = yield* startWatchedBackend(() => Effect.succeed(200));
      yield* TestClock.adjust("45 seconds");
      yield* instance.stop();
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(requests, [0, 15_000, 30_000, 45_000]);
      assert.deepEqual(events, ["spawn", "close"]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("resets two failures on recovery and restores the healthy interval", () =>
    Effect.gen(function* () {
      const { requests, events } = yield* startWatchedBackend((attempt) =>
        Effect.succeed(attempt % 3 === 0 ? 200 : 503),
      );
      yield* TestClock.adjust("50 seconds");
      assert.deepEqual(requests, [0, 15_000, 20_000, 25_000, 40_000, 45_000, 50_000]);
      assert.deepEqual(events, ["spawn"]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "snapshots three sequential timeouts and restarts once after teardown and backoff",
    () =>
      Effect.gen(function* () {
        const { instance, requests, events, snapshots, hangLogs, restartScheduled } =
          yield* startWatchedBackend((attempt) =>
            attempt <= 3 ? Effect.never : Effect.succeed(200),
          );
        yield* TestClock.adjust(39_999);
        assert.deepEqual(requests, [0, 15_000, 25_000, 35_000]);
        assert.deepEqual(events, ["spawn"]);
        yield* TestClock.adjust(1);
        yield* restartScheduled;
        assert.deepEqual(events, ["spawn", "snapshot", "kill 123", "close"]);
        assert.lengthOf(snapshots, 1);
        assert.match(snapshots[0]!, /hung.*pid=123.*consecutiveFailures=3/i);
        assert.lengthOf(hangLogs, 1);
        assert.include(hangLogs[0]!, { pid: 123, consecutiveFailures: 3 });
        assert.isTrue((yield* instance.snapshot).restartScheduled);
        yield* TestClock.adjust(499);
        assert.lengthOf(events, 4);
        yield* TestClock.adjust(1);
        assert.isTrue((yield* instance.snapshot).ready);
        yield* TestClock.adjust("30 seconds");
        assert.deepEqual(events, ["spawn", "snapshot", "kill 123", "close", "spawn"]);
        assert.deepEqual(requests.slice(4), [40_500, 55_500, 70_500]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("cancels a pending watchdog restart when stopped during backoff", () =>
    Effect.gen(function* () {
      const { instance, events, requests, restartScheduled } = yield* startWatchedBackend(() =>
        Effect.succeed(503),
      );
      yield* TestClock.adjust(25_000);
      assert.deepEqual(requests, [0, 15_000, 20_000, 25_000]);
      yield* restartScheduled;
      yield* TestClock.adjust(499);
      assert.isTrue((yield* instance.snapshot).restartScheduled);
      yield* instance.stop();
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(events, ["spawn", "snapshot", "kill 123", "close"]);
      assert.isFalse((yield* instance.snapshot).restartScheduled);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["win32", "linux"] as const)(
    "falls back to the child PID when tree termination fails on %s",
    (platform) =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const taskkill = yield* Deferred.make<ChildProcess.StandardCommand>();
        const killed = yield* Deferred.make<void>();
        using kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
          if (pid < 0) throw new Error("No process group");
          Deferred.doneUnsafe(killed, Effect.void);
          return true;
        });
        const spawner = ChildProcessSpawner.make((command) => {
          if (command._tag === "StandardCommand" && command.command !== baseConfig.executablePath) {
            return Deferred.succeed(taskkill, command).pipe(
              Effect.as(makeProcess({ exitCode: Effect.never })),
            );
          }
          return Effect.succeed(makeProcess({ exitCode: Deferred.await(exit) }));
        });
        const run = yield* DesktopBackendManager.runBackendProcess({
          ...baseConfig,
          desktopTelemetryStream: Stream.empty,
          wallClockNow: () => 0,
          onReady: () => Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
        }).pipe(
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provideService(HostProcess.Environment, { SystemRoot: "D:\\Windows" }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(
            layerHttpClient((request) =>
              Deferred.isDone(ready).pipe(
                Effect.map((done) => responseForRequest(request, done ? 503 : 200)),
              ),
            ),
          ),
          Effect.forkChild,
        );
        yield* Deferred.await(ready);
        yield* TestClock.adjust("25 seconds");
        if (platform === "win32") {
          const command = yield* Deferred.await(taskkill);
          assert.equal(command.command, "D:\\Windows\\System32\\taskkill.exe");
          assert.deepEqual(command.args, ["/pid", "123", "/T", "/F"]);
          yield* TestClock.adjust(4_999);
          assert.isEmpty(kill.mock.calls);
          yield* TestClock.adjust(1);
        }
        yield* Deferred.await(killed);
        assert.deepEqual(
          kill.mock.calls,
          platform === "win32"
            ? [[123, "SIGKILL"]]
            : [
                [-123, "SIGKILL"],
                [123, "SIGKILL"],
              ],
        );
        yield* Deferred.succeed(exit, ChildProcessSpawner.ExitCode(1));
        yield* Fiber.join(run);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["probe", "retry interval"] as const)(
    "discards the failure streak when the host resumes during the third %s",
    (phase) =>
      Effect.gen(function* () {
        let wall = 0;
        const { requests, events } = yield* startWatchedBackend(
          (attempt) => {
            if (phase === "probe" && attempt === 3) {
              wall += 20_001;
            }
            return Effect.succeed(attempt <= (phase === "probe" ? 5 : 4) ? 503 : 200);
          },
          { wallClockNow: () => wall },
        );
        yield* TestClock.adjust("21 seconds");
        if (phase === "retry interval") wall += 20_001;
        yield* TestClock.adjust("29 seconds");
        assert.deepEqual(requests, [
          0,
          15_000,
          20_000,
          25_000,
          ...(phase === "probe" ? [25_000] : []),
          30_000,
          35_000,
          50_000,
        ]);
        assert.deepEqual(events, ["spawn"]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["retry", "in flight", "failure"] as const)(
    "stops without a hang report or restart during the third heartbeat %s",
    (phase) =>
      Effect.gen(function* () {
        const shutdown = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();
        const { instance, requests, events, hangLogs } = yield* startWatchedBackend(
          (attempt) =>
            attempt < 3
              ? Effect.succeed(503)
              : Deferred.await(shutdown).pipe(
                  Effect.andThen(phase === "failure" ? Effect.succeed(503) : Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                ),
          {
            onShutdown: Deferred.succeed(shutdown, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
            ),
          },
        );
        yield* TestClock.adjust(phase === "retry" ? 21_000 : 25_000);
        const stop = yield* instance.stop().pipe(Effect.forkChild);
        yield* Deferred.await(shutdown);
        if (phase === "failure") yield* TestClock.adjust("1 second");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(stop);
        assert.lengthOf(requests, phase === "retry" ? 3 : 4);
        if (phase === "in flight") assert.isTrue(yield* Deferred.isDone(interrupted));
        yield* TestClock.adjust("1 minute");
        assert.deepEqual(events, ["spawn", "close"]);
        assert.isEmpty(hangLogs);
        assert.isFalse((yield* instance.snapshot).desiredRunning);
        assert.isFalse((yield* instance.snapshot).restartScheduled);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("notifies readiness waiters on HTTP readiness and stop without clock advancement", () =>
    Effect.gen(function* () {
      const probe = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.acquireRelease(
              Effect.succeed(
                makeProcess({
                  exitCode: Deferred.await(exit),
                  kill: () =>
                    Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
                }),
              ),
              () => Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)),
            ),
          ),
        ),
        httpClientLayer: Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Deferred.succeed(probe, undefined).pipe(
              Effect.andThen(Deferred.await(ready)),
              Effect.as(HttpClientResponse.fromWeb(request, new Response("{}"))),
            ),
          ),
        ),
      });
      yield* instance.start;
      yield* Deferred.await(probe);
      const waiter = yield* instance.waitForReady(Duration.seconds(15)).pipe(Effect.forkChild);
      yield* Deferred.succeed(ready, undefined);
      assert.isTrue(yield* Fiber.join(waiter));
      yield* instance.stop();
      assert.isFalse(yield* instance.waitForReady(Duration.seconds(15)));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("notices a WSL backend soon after it listens despite slow refused connects", () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const refused = yield* Deferred.make<void>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const instance = yield* makeTestInstance({
        config: { ...baseConfig, httpBaseUrl: new URL("http://172.20.84.98:3773") },
        onReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.acquireRelease(
              Effect.succeed(makeProcess({ exitCode: Deferred.await(exit) })),
              () => Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)),
            ),
          ),
        ),
        // Earlier connects are still pending when the server starts listening at 300 ms.
        httpClientLayer: layerHttpClient((request) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) =>
              now < 300
                ? Deferred.await(refused).pipe(Effect.as(responseForRequest(request, 503)))
                : Effect.succeed(responseForRequest(request, 200)),
            ),
          ),
        ),
      });
      yield* instance.start;
      yield* TestClock.adjust(Duration.millis(600));

      assert.isTrue(yield* Deferred.isDone(ready));
      yield* instance.stop();
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("spawns the backend with fd3 bootstrap and fd4 telemetry", () =>
    Effect.gen(function* () {
      let spawnedCommand: ChildProcess.Command | undefined;
      let bootstrapJson = "";
      let telemetryJson = "";
      let readyCount = 0;
      const ready = yield* Deferred.make<void>();
      const exited = yield* Queue.unbounded<void>();

      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            spawnedCommand = command;
            if (command._tag === "StandardCommand") {
              const fd3 = command.options.additionalFds?.fd3;
              if (fd3?.type === "input" && fd3.stream) {
                bootstrapJson = yield* fd3.stream.pipe(Stream.decodeText(), Stream.mkString);
              }
              const fd4 = command.options.additionalFds?.fd4;
              if (fd4?.type === "input" && fd4.stream) {
                telemetryJson = yield* fd4.stream.pipe(Stream.decodeText(), Stream.mkString);
              }
            }

            return makeProcess({
              exitCode: Deferred.await(ready).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            });
          }),
        ),
      );

      const instance = yield* makeTestInstance({
        config: {
          ...baseConfig,
          bootstrap: configWithObservability,
        },
        spawnerLayer: layerSpawner,
        desktopTelemetryStream: Stream.encodeText(
          Stream.make('{"version":1,"type":"desktopTelemetryHello","electronPid":123}\n'),
        ),
        onReady: Effect.sync(() => {
          readyCount += 1;
        }).pipe(Effect.andThen(Deferred.succeed(ready, void 0)), Effect.asVoid),
        backendOutputLog: {
          persistFailure: () => Queue.offer(exited, void 0).pipe(Effect.asVoid),
        },
      });

      yield* instance.start;
      yield* Queue.take(exited);

      assert.equal(readyCount, 1);
      assert.isDefined(spawnedCommand);
      if (spawnedCommand._tag !== "StandardCommand") {
        throw new Error("Expected backend to spawn a standard command.");
      }

      assert.equal(spawnedCommand.command, "/electron");
      assert.deepEqual(spawnedCommand.args, ["/server/bin.mjs", "--bootstrap-fd", "3"]);
      assert.equal(spawnedCommand.options.cwd, "/server");
      assert.equal(spawnedCommand.options.extendEnv, true);
      assert.equal(spawnedCommand.options.stdout, "pipe");
      assert.equal(spawnedCommand.options.stderr, "pipe");
      assert.equal(spawnedCommand.options.killSignal, "SIGTERM");
      assert.isDefined(spawnedCommand.options.forceKillAfter);
      assert.equal(spawnedCommand.options.additionalFds?.fd4?.type, "input");
      assert.equal(spawnedCommand.options.additionalFds?.fd5?.type, "output");
      assert.equal(
        Duration.toMillis(Duration.fromInputUnsafe(spawnedCommand.options.forceKillAfter)),
        5_000,
      );

      assert.deepEqual(yield* decodeBootstrap(bootstrapJson), configWithObservability);
      assert.equal(
        telemetryJson,
        '{"version":1,"type":"desktopTelemetryHello","electronPid":123}\n',
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reports a SIGKILL exit without an exit code", () =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<never, PlatformError.PlatformError>();
      const exitCause = PlatformError.systemError({
        _tag: "Unknown",
        module: "ChildProcess",
        method: "exitCode",
        cause: new Error("Process interrupted due to receipt of signal: 'SIGKILL'"),
      });
      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(makeProcess({ exitCode: Deferred.await(exited) })),
        ),
      );

      yield* Deferred.fail(exited, exitCause);
      const exit = yield* DesktopBackendManager.runBackendProcess({
        ...baseConfig,
        desktopTelemetryStream: Stream.empty,
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSpawner, layerHealthyHttpClient)));

      assert.deepEqual(exit, { code: Option.none(), reason: "killed by SIGKILL" });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reports child exit before waiting for trailing output to drain", () =>
    Effect.gen(function* () {
      const exitObserved = yield* Deferred.make<void>();
      const finishOutputDrain = yield* Deferred.make<void>();
      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeProcess({
              stdout: Stream.fromEffect(
                Deferred.await(finishOutputDrain).pipe(
                  Effect.as(new TextEncoder().encode("trailing output\n")),
                ),
              ),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            }),
          ),
        ),
      );

      const runFiber = yield* DesktopBackendManager.runBackendProcess({
        ...baseConfig,
        desktopTelemetryStream: Stream.empty,
        onExitObserved: () => Deferred.succeed(exitObserved, void 0).pipe(Effect.asVoid),
      }).pipe(Effect.provide(Layer.merge(layerSpawner, layerHealthyHttpClient)), Effect.forkChild);

      yield* Deferred.await(exitObserved);
      assert.isUndefined(runFiber.pollUnsafe());

      yield* Deferred.succeed(finishOutputDrain, void 0);
      assert.equal((yield* Fiber.join(runFiber)).code.pipe(Option.getOrUndefined), 1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("becomes ready from the server ready line while HTTP probes stall", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const probeStarted = yield* Deferred.make<void>();
        const heartbeatStarted = yield* Deferred.make<void>();
        const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const readyLine = encodeDesktopTelemetryControl({ version: 1, type: "serverReady" });
        const instance = yield* makeTestInstance({
          spawnerLayer: Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeProcess({
                  getOutputFd: (fd) =>
                    fd === 5
                      ? Stream.fromEffect(Deferred.await(probeStarted)).pipe(
                          Stream.flatMap(() => Stream.encodeText(Stream.make(`${readyLine}\n`))),
                        )
                      : Stream.empty,
                  exitCode: Deferred.await(exit),
                  kill: () =>
                    Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
                }),
              ),
            ),
          ),
          httpClientLayer: layerHttpClient(() =>
            Deferred.succeed(probeStarted, undefined).pipe(
              Effect.flatMap((first) =>
                first ? Effect.void : Deferred.succeed(heartbeatStarted, undefined),
              ),
              Effect.andThen(Effect.never),
            ),
          ),
        });

        yield* instance.start;
        assert.isTrue(yield* instance.waitForReady(Duration.seconds(15)));
        yield* TestClock.adjust("15 seconds");
        assert.isTrue(yield* Deferred.isDone(heartbeatStarted));
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("continues routing desktop telemetry control messages after an invalid line", () =>
    Effect.gen(function* () {
      const handled = yield* Deferred.make<boolean>();
      const controlMessage = encodeDesktopTelemetryControl({
        version: 1,
        type: "setDiagnosticsDemand",
        enabled: true,
      });
      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeProcess({
              getOutputFd: (fd) =>
                fd === 5
                  ? Stream.encodeText(Stream.make(`not-json\n${controlMessage}\n`))
                  : Stream.empty,
              exitCode: Deferred.await(handled).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            }),
          ),
        ),
      );
      const instance = yield* makeTestInstance({
        spawnerLayer: layerSpawner,
        desktopTelemetryPublisher: {
          handleControlForSource: (_sourceId, message) =>
            message.type === "setDiagnosticsDemand"
              ? Deferred.succeed(handled, message.enabled).pipe(Effect.asVoid)
              : Effect.void,
        },
      });

      yield* instance.start;
      assert.isTrue(yield* Deferred.await(handled));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("stops the scoped process with output still pending", () =>
    Effect.gen(function* () {
      let startCount = 0;
      let closedCount = 0;
      const closed = yield* Deferred.make<void>();
      const teardownStarted = yield* Deferred.make<void>();
      const finishTeardown = yield* Deferred.make<void>();
      const startedPids = yield* Queue.unbounded<number>();
      const ready = yield* Deferred.make<void>();
      const backendReadyFlag = yield* Ref.make(false);
      let shutdownCount = 0;
      let persistedFailureCount = 0;
      let discardedSessionCount = 0;
      let removedTelemetrySources = 0;

      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            const scope = yield* Scope.Scope;
            startCount += 1;
            yield* Queue.offer(startedPids, 123);
            const close = Deferred.succeed(teardownStarted, undefined).pipe(
              Effect.andThen(Deferred.await(finishTeardown)),
              Effect.andThen(
                Effect.sync(() => {
                  closedCount += 1;
                }),
              ),
              Effect.andThen(Deferred.succeed(closed, void 0)),
              Effect.asVoid,
            );

            yield* Scope.addFinalizer(scope, close);

            return makeProcess({
              stdout: Stream.never,
              exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
              kill: () => close,
            });
          }),
        ),
      );

      const instance = yield* makeTestInstance({
        spawnerLayer: layerSpawner,
        onReady: Ref.set(backendReadyFlag, true).pipe(
          Effect.andThen(Deferred.succeed(ready, void 0)),
          Effect.asVoid,
        ),
        onShutdown: Ref.set(backendReadyFlag, false).pipe(
          Effect.andThen(
            Effect.sync(() => {
              shutdownCount += 1;
            }),
          ),
        ),
        backendOutputLog: {
          persistFailure: () =>
            Effect.sync(() => {
              persistedFailureCount += 1;
            }),
          discardSession: Effect.sync(() => {
            discardedSessionCount += 1;
          }),
        },
        desktopTelemetryPublisher: {
          removeControlSource: () =>
            Effect.sync(() => {
              removedTelemetrySources += 1;
            }),
        },
      });
      assert.isTrue(Option.isNone(yield* instance.currentConfig));

      yield* instance.start;
      assert.equal(yield* Queue.take(startedPids), 123);
      yield* Deferred.await(ready);
      assert.isTrue(yield* Ref.get(backendReadyFlag));
      assert.deepEqual(yield* instance.currentConfig, Option.some(baseConfig));

      const runningSnapshot = yield* instance.snapshot;
      assert.equal(runningSnapshot.ready, true);
      assert.deepEqual(runningSnapshot.activePid, Option.some(123));

      const stopFiber = yield* instance.stop().pipe(Effect.forkChild);
      yield* Deferred.await(teardownStarted).pipe(Effect.timeout("1 second"));
      assert.isFalse(yield* Ref.get(backendReadyFlag));
      assert.equal(shutdownCount, 1);
      yield* Deferred.succeed(finishTeardown, undefined);
      yield* Fiber.join(stopFiber).pipe(Effect.timeout("1 second"));
      assert.equal(startCount, 1);
      assert.equal(closedCount, 1);
      assert.equal(persistedFailureCount, 0);
      assert.equal(discardedSessionCount, 1);
      assert.equal(removedTelemetrySources, 1);

      const stoppedSnapshot = yield* instance.snapshot;
      assert.isFalse(yield* Ref.get(backendReadyFlag));
      assert.equal(shutdownCount, 1);
      assert.equal(stoppedSnapshot.desiredRunning, false);
      assert.equal(stoppedSnapshot.ready, false);
      assert.equal(Option.isNone(stoppedSnapshot.activePid), true);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("restarts when start is requested during stop teardown", () =>
    Effect.gen(function* () {
      const starts = yield* Queue.unbounded<number>();
      const teardownStarted = yield* Deferred.make<void>();
      const finishTeardown = yield* Deferred.make<void>();
      let startCount = 0;

      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            const scope = yield* Scope.Scope;
            const closed = yield* Deferred.make<void>();
            startCount += 1;
            yield* Queue.offer(starts, startCount);
            if (startCount === 1) {
              yield* Scope.addFinalizer(
                scope,
                Deferred.succeed(teardownStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(finishTeardown)),
                  Effect.andThen(Deferred.succeed(closed, undefined)),
                  Effect.asVoid,
                ),
              );
            } else {
              yield* Scope.addFinalizer(
                scope,
                Deferred.succeed(closed, undefined).pipe(Effect.asVoid),
              );
            }
            return makeProcess({
              exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            });
          }),
        ),
      );

      const instance = yield* makeTestInstance({
        spawnerLayer: layerSpawner,
        httpClientLayer: layerHttpClient(() => Effect.never),
      });

      yield* instance.start;
      assert.equal(yield* Queue.take(starts), 1);

      const stopFiber = yield* instance.stop().pipe(Effect.forkChild);
      yield* Deferred.await(teardownStarted).pipe(Effect.timeout("1 second"));
      yield* instance.start;
      assert.equal((yield* instance.snapshot).desiredRunning, true);

      yield* Deferred.succeed(finishTeardown, undefined);
      yield* Fiber.join(stopFiber).pipe(Effect.timeout("1 second"));
      yield* TestClock.adjust(Duration.millis(500));

      assert.equal(yield* Queue.take(starts).pipe(Effect.timeout("1 second")), 2);
      const restarted = yield* instance.snapshot;
      assert.equal(restarted.desiredRunning, true);
      assert.deepEqual(restarted.activePid, Option.some(123));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reports state-directory ownership once without scheduling another backend", () =>
    Effect.gen(function* () {
      let startCount = 0;
      const refused = yield* Deferred.make<void>();
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.sync(() => {
              startCount += 1;
              return makeProcess({
                exitCode: Effect.succeed(
                  ChildProcessSpawner.ExitCode(SERVER_EXIT_CODE_STATE_DIR_OWNED),
                ),
              });
            }),
          ),
        ),
        httpClientLayer: layerHttpClient(() => Effect.never),
        onStateDirOwned: Deferred.succeed(refused, undefined).pipe(Effect.asVoid),
      });
      yield* instance.start;
      yield* Deferred.await(refused);
      const snapshot = yield* instance.snapshot;
      assert.isFalse(snapshot.desiredRunning);
      assert.isFalse(snapshot.restartScheduled);
      yield* TestClock.adjust(Duration.minutes(1));
      assert.equal(startCount, 1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  // A policy refusal is reported on the first exit, since retrying cannot fix it.
  it.effect.each([
    { code: 1, exits: 3, managedPolicy: false },
    { code: SERVER_EXIT_CODE_MANAGED_POLICY, exits: 1, managedPolicy: true },
  ])(
    "reports exit $code with the server output after $exits exits",
    ({ code, exits, managedPolicy }) =>
      Effect.gen(function* () {
        const message = "Error: Cannot find module 'zod/v4' in /Users/René";
        let exitCount = 0;
        const firstExit = yield* Deferred.make<void>();
        const reports = yield* Queue.unbounded<{
          readonly exitCount: number;
          readonly failure: DesktopBackendManager.BackendStartupFailure;
        }>();
        const instance = yield* makeTestInstance({
          spawnerLayer: Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeProcess({
                  // "é" split across chunks must not decode as U+FFFD, and the 4,000-char cut
                  // lands inside the emoji's surrogate pair.
                  stderr: Stream.make(
                    new TextEncoder().encode(
                      `😀${"x".repeat(3_999 - message.length)}${message.slice(0, -1)}`,
                    ),
                    new Uint8Array([0xc3]),
                    new Uint8Array([0xa9]),
                  ),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
                }),
              ),
            ),
          ),
          httpClientLayer: layerHttpClient(() => Effect.never),
          backendOutputLog: {
            persistFailure: () => {
              exitCount += 1;
              return Deferred.succeed(firstExit, undefined).pipe(Effect.asVoid);
            },
          },
          onStartupFailure: (failure) =>
            Queue.offer(reports, { exitCount, failure }).pipe(Effect.asVoid),
        });
        yield* instance.start;
        yield* Deferred.await(firstExit);
        yield* TestClock.adjust(Duration.minutes(1));
        const { exitCount: exitsWhenReported, failure } = yield* Queue.take(reports);
        assert.equal(exitsWhenReported, exits);
        assert.equal(failure.reason, `The server could not start (code=${code}).`);
        assert.equal(failure.managedPolicy, managedPolicy);
        assert.isTrue(failure.output.endsWith(message));
        assert.isTrue(failure.output.isWellFormed());
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("waits out a slow startup and reports one that never becomes ready", () =>
    Effect.gen(function* () {
      const reports = yield* Queue.unbounded<DesktopBackendManager.BackendStartupFailure>();
      const startInstance = (status: Ref.Ref<number>, onReady?: Effect.Effect<void>, stdout = "") =>
        makeTestInstance({
          spawnerLayer: Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeProcess({
                  exitCode: Effect.never,
                  stdout: Stream.make(new TextEncoder().encode(stdout)),
                }),
              ),
            ),
          ),
          httpClientLayer: layerHttpClient((request) =>
            Ref.get(status).pipe(Effect.map((code) => responseForRequest(request, code))),
          ),
          onStartupFailure: (failure) => Queue.offer(reports, failure).pipe(Effect.asVoid),
          ...(onReady ? { onReady } : {}),
        }).pipe(Effect.tap((instance) => instance.start));

      const slowStatus = yield* Ref.make(503);
      const ready = yield* Deferred.make<void>();
      yield* startInstance(slowStatus, Deferred.succeed(ready, undefined).pipe(Effect.asVoid));
      yield* TestClock.adjust(Duration.seconds(66));
      yield* Ref.set(slowStatus, 200);
      yield* TestClock.adjust(Duration.millis(100));
      yield* Deferred.await(ready);
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));

      const migratingStatus = yield* Ref.make(503);
      const migrated = yield* Deferred.make<void>();
      yield* startInstance(
        migratingStatus,
        Deferred.succeed(migrated, undefined).pipe(Effect.asVoid),
        // Enough progress lines that the start line scrolls out of the output tail.
        `INFO ${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n` +
          Array.from(
            { length: 80 },
            (_, index) =>
              `INFO ${DATABASE_MIGRATION_PROGRESS_MESSAGE} migration=${index}_Migration progress="${index + 1} of 80"\n`,
          ).join(""),
      );
      yield* TestClock.adjust(Duration.minutes(10));
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      yield* Ref.set(migratingStatus, 200);
      yield* TestClock.adjust(Duration.millis(100));
      yield* Deferred.await(migrated);

      yield* startInstance(
        yield* Ref.make(503),
        undefined,
        `${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n${DATABASE_MIGRATIONS_FINISHED_MESSAGE}\n`,
      );
      yield* TestClock.adjust(Duration.seconds(179));
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      yield* TestClock.adjust(Duration.seconds(1));
      const failure = yield* Queue.take(reports);
      assert.equal(failure.reason, "The server started but did not become ready in time.");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("the quit stop keeps waiting for a backend that outlasts its deadline", () =>
    Effect.gen(function* () {
      const spawned = yield* Deferred.make<void>();
      const teardownStarted = yield* Deferred.make<void>();
      const releaseTeardown = yield* Deferred.make<void>();
      const teardownFinished = yield* Deferred.make<void>();
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const scope = yield* Scope.Scope;
              yield* Deferred.succeed(spawned, undefined);
              yield* Scope.addFinalizer(
                scope,
                Deferred.succeed(teardownStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseTeardown)),
                  Effect.andThen(Deferred.succeed(teardownFinished, undefined)),
                  Effect.asVoid,
                ),
              );
              return makeProcess({
                exitCode: Deferred.await(teardownFinished).pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(0)),
                ),
              });
            }),
          ),
        ),
        httpClientLayer: layerHttpClient(() => Effect.never),
      });
      yield* instance.start;
      yield* Deferred.await(spawned);

      // App quit and the updater stop every backend with this deadline.
      const quitDone = yield* Deferred.make<void>();
      const quitFiber = yield* instance
        .stop({ timeout: DesktopBackendManager.BACKEND_QUIT_STOP_TIMEOUT })
        .pipe(Effect.andThen(Deferred.succeed(quitDone, undefined)), Effect.forkChild);

      yield* Deferred.await(teardownStarted);
      // Past the quit deadline, quit must still wait for the backend to exit.
      yield* TestClock.adjust(Duration.seconds(9));
      assert.isFalse(yield* Deferred.isDone(quitDone));

      yield* Deferred.succeed(releaseTeardown, undefined);
      yield* Fiber.join(quitFiber);
      assert.isTrue(yield* Deferred.isDone(teardownFinished));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("scrubs Linux AppImage runtime env when spawning extended-env backend processes", () =>
    Effect.gen(function* () {
      const capturedEnv = yield* Ref.make<Record<string, unknown> | undefined>(undefined);
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            Effect.acquireRelease(
              Effect.gen(function* () {
                if (command._tag === "StandardCommand") {
                  yield* Ref.set(capturedEnv, command.options.env);
                }
                return makeProcess({
                  exitCode: Deferred.await(exit),
                  kill: () =>
                    Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
                });
              }),
              () => Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)),
            ),
          ),
        ),
      });

      yield* instance.start;
      assert.isTrue(yield* instance.waitForReady(Duration.seconds(5)));
      const env = yield* Ref.get(capturedEnv);
      assert.isDefined(env);
      assert.isUndefined(env?.APPIMAGE);
      assert.isUndefined(env?.APPDIR);
      assert.isUndefined(env?.ARGV0);
      assert.isUndefined(env?.OWD);
      assert.equal(env?.PATH, "/usr/local/bin:/usr/bin");
      assert.equal(env?.LD_LIBRARY_PATH, "/usr/lib");
      assert.equal(env?.ELECTRON_RUN_AS_NODE, "1");
      yield* instance.stop();
    }).pipe(
      Effect.provideService(HostProcess.Environment, {
        APPIMAGE: "/opt/Co-op-Code.AppImage",
        APPDIR: "/tmp/.mount_coop",
        ARGV0: "/opt/Co-op-Code.AppImage",
        OWD: "/home/dev",
        PATH: "/tmp/.mount_coop/usr/bin:/usr/local/bin:/usr/bin",
        LD_LIBRARY_PATH: "/tmp/.mount_coop/usr/lib:/usr/lib",
      }),
      Effect.provide(TestClock.layer()),
    ),
  );

  it.effect("verifies desktop readiness proof and supports 404 fallback when unmounted", () =>
    Effect.gen(function* () {
      const secret = "test-readiness-secret";
      const challenge = "challenge-123";
      const validProof = yield* desktopReadinessProof(secret, challenge).pipe(
        Effect.provide(NodeCrypto.layerMac),
      );
      const probe = yield* DesktopBackendManager.makeDesktopReadinessProbe({
        secret,
        challenge,
        fallbackPath: "/.well-known/coop/environment",
      }).pipe(Effect.provide(NodeCrypto.layerMac));

      let proofAttempts = 0;
      const exit1 = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const instance1 = yield* makeTestInstance({
        config: { ...baseConfig, readinessProbe: Effect.succeed(probe) },
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.acquireRelease(
              Effect.succeed(
                makeProcess({
                  exitCode: Deferred.await(exit1),
                  kill: () =>
                    Deferred.succeed(exit1, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
                }),
              ),
              () => Deferred.succeed(exit1, ChildProcessSpawner.ExitCode(0)),
            ),
          ),
        ),
        httpClientLayer: Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            const url = new URL(request.url);
            assert.equal(url.pathname, DESKTOP_READINESS_PROOF_PATH);
            assert.equal(url.searchParams.get(DESKTOP_READINESS_CHALLENGE_PARAM), challenge);
            proofAttempts += 1;
            const body = proofAttempts === 1 || proofAttempts === 3 ? "wrong-proof" : validProof;
            return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body)));
          }),
        ),
      });
      yield* instance1.start;
      const readyFiber = yield* instance1.waitForReady(Duration.seconds(5)).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(200));
      assert.isTrue(yield* Fiber.join(readyFiber));
      assert.equal(proofAttempts, 2);
      yield* TestClock.adjust("15 seconds");
      assert.equal(proofAttempts, 3);
      yield* TestClock.adjust("5 seconds");
      assert.equal(proofAttempts, 4);
      yield* instance1.stop();

      // When server returns 404 for the proof route, falls back to /.well-known/coop/environment.
      const seenPaths: Array<string> = [];
      const exit2 = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const instance2 = yield* makeTestInstance({
        config: { ...baseConfig, readinessProbe: Effect.succeed(probe) },
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.acquireRelease(
              Effect.succeed(
                makeProcess({
                  exitCode: Deferred.await(exit2),
                  kill: () =>
                    Deferred.succeed(exit2, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
                }),
              ),
              () => Deferred.succeed(exit2, ChildProcessSpawner.ExitCode(0)),
            ),
          ),
        ),
        httpClientLayer: Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            const url = new URL(request.url);
            seenPaths.push(url.pathname);
            if (url.pathname === DESKTOP_READINESS_PROOF_PATH) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 })),
              );
            }
            return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}")));
          }),
        ),
      });
      yield* instance2.start;
      assert.isTrue(yield* instance2.waitForReady(Duration.seconds(5)));
      yield* TestClock.adjust("15 seconds");
      const expectedPaths = [DESKTOP_READINESS_PROOF_PATH, "/.well-known/coop/environment"];
      assert.deepEqual(seenPaths, [...expectedPaths, ...expectedPaths]);
      yield* instance2.stop();
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
