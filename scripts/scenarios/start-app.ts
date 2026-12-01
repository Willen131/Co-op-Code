#!/usr/bin/env node
// The app command of e2e.config.ts: starts the dev stack of the checkout it runs in on a fresh
// Co-op Code home. e2e stops it with a signal, which ends the scope and the processes it started.
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Windows directory junctions need an explicit link type.
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { mergePathEntries } from "@coop-code/shared/shell";
import * as HostProcess from "@coop-code/shared/HostProcess";
import * as NetService from "@coop-code/shared/Net";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { ScenarioError } from "./shell.ts";

// The dev runner's web port is 5733 plus an offset. Mirror of BASE_WEB_PORT in dev-runner.ts.
const BASE_WEB_PORT = 5733;
// The replay agent `vp run dev` registers: free, recorded turns through the real adapter.
const REPLAY = { instanceId: "devReplay", model: "showcase" };
// Generated text (titles) cannot go to the replay agent: the server swaps an ACP agent for the
// first enabled real provider, else its default, Codex. So every provider it could fall back to
// is off and Codex is a command that only fails: no run reaches a paid model.
// Mirror of TEXT_GENERATION_FALLBACK_DRIVERS in shared/serverSettings.
const REAL_PROVIDERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "muse",
  "pi",
  "opencode",
  "antigravity",
];

// The server labels its environment with the host's name, probed through these commands.
// Captures must not depend on, or show, the machine that made them.
const HOST_LABEL_SHIM = `#!/bin/sh
case "$*" in
  "--pretty" | "--get ComputerName") echo "Scenario" ;;
  *) for real in /usr/bin /usr/sbin /bin; do
       [ -x "$real/$(basename "$0")" ] && exec "$real/$(basename "$0")" "$@"
     done
     exit 127 ;;
esac
`;

const encodeSettings = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const prepareHome = Effect.fn("startApp.prepareHome")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.remove(home, { recursive: true, force: true });
  const windows = yield* HostProcess.isWindows;
  const state = path.join(home, windows ? "scenario-state" : "userdata");
  yield* fs.makeDirectory(state, { recursive: true });
  if (windows)
    yield* Effect.promise(() => NodeFSP.symlink(state, path.join(home, "userdata"), "junction"));
  const browserDir = path.resolve(home, "../scenario-preview-runtime/tools/chrome-headless-shell");
  yield* fs.makeDirectory(browserDir, { recursive: true });
  yield* fs.makeDirectory(path.join(home, "tools"));
  yield* Effect.promise(() =>
    NodeFSP.symlink(
      browserDir,
      path.join(home, "tools/chrome-headless-shell"),
      windows ? "junction" : "dir",
    ),
  );
  yield* fs.makeDirectory(path.join(home, "bin"));
  const bin = path.join(home, "bin");
  const noModel = path.join(bin, windows ? "no-model.cmd" : "no-model");
  if (windows) {
    yield* fs.writeFileString(
      noModel,
      "@echo off\r\necho scenarios run no model 1>&2\r\nexit /b 1\r\n",
    );
    yield* fs.writeFileString(
      path.join(bin, "cursor.cmd"),
      '@echo off\r\nnode "%~dp0record-editor.cjs" %*\r\n',
    );
    yield* fs.writeFileString(
      path.join(bin, "record-editor.cjs"),
      `require("node:fs").writeFileSync(require("node:path").join(__dirname, "../editor-args.txt"), process.argv.slice(2).join("\\n") + "\\n");\n`,
    );
  } else {
    for (const command of ["hostnamectl", "scutil"]) {
      const shim = path.join(home, "bin", command);
      yield* fs.writeFileString(shim, HOST_LABEL_SHIM);
      yield* fs.chmod(shim, 0o755);
    }
    // Editor discovery is cached, so the recording shim must exist before the server starts.
    const editor = path.join(home, "bin", "cursor");
    yield* fs.writeFileString(
      editor,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "$(dirname "$0")/../editor-args.txt"\n`,
    );
    yield* fs.chmod(editor, 0o755);
    yield* fs.writeFileString(noModel, "#!/bin/sh\necho 'scenarios run no model' >&2\nexit 1\n");
    yield* fs.chmod(noModel, 0o755);
  }
  yield* fs.writeFileString(
    path.join(home, "userdata/settings.json"),
    yield* encodeSettings({
      defaultModelSelection: REPLAY,
      providerInstances: {
        ...Object.fromEntries(
          REAL_PROVIDERS.map((driver) => [
            driver,
            {
              driver,
              enabled: false,
              ...(driver === "codex" ? { config: { binaryPath: noModel } } : {}),
            },
          ]),
        ),
        // CLI validation precedes the ACP session that publishes the replay agent’s model.
        [REPLAY.instanceId]: {
          driver: "acpRegistry",
          enabled: true,
          config: { source: "local", customModels: [REPLAY.model] },
        },
      },
    }),
  );
});

/** Starts a process in the caller's scope and hands each line it prints to `onLine`. */
export const start = Effect.fn("startApp.start")(function* (input: {
  readonly cwd: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly onLine: (line: string) => Effect.Effect<void, never, FileSystem.FileSystem>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(input.command, [...input.args], {
      cwd: input.cwd,
      env: input.env,
      extendEnv: false,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
      forceKillAfter: "5 seconds",
    }),
  );
  yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach(input.onLine),
    Effect.ignore,
    Effect.forkScoped,
  );
  return child;
});

const startApp = Effect.fn("startApp")(function* (input: {
  readonly surface: "web";
  readonly home: string;
  readonly ports: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const net = yield* NetService.NetService;
  const node = yield* HostProcess.ExecutablePath;
  const checkout = yield* HostProcess.WorkingDirectory;
  const hostEnvironment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  yield* prepareHome(input.home);
  const env = {
    ...hostEnvironment,
    PATH: mergePathEntries(
      path.join(input.home, "bin"),
      hostEnvironment.PATH ?? hostEnvironment.Path,
      platform,
    ),
    COOP_CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
  };
  const devRunner = (mode: string, args: ReadonlyArray<string>) => [
    "scripts/dev-runner.ts",
    mode,
    "--home-dir",
    input.home,
    "--no-seed",
    ...args,
  ];

  // e2e opens the app at this host, so the web server is told to bind exactly it. Left to its
  // default, `localhost`, it binds ::1 alone on machines that resolve the name to IPv6 first.
  const [host = "", webPort = ""] = input.ports;
  const origin = `http://${host}:${webPort}`;
  const serverPort = String(yield* net.reserveLoopbackPort());
  const token = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const credential = `${token}${token}`.replaceAll("-", "");
  // Readiness can precede the startup announcement. The dev server accepts this reusable local grant.
  yield* fs.writeFileString(path.join(input.home, "pairing-path"), `/pair#token=${credential}`, {
    mode: 0o600,
  });
  const ports = ["--port", serverPort, "--dev-url", origin];
  const webEnv = { ...env, COOP_CODE_PORT_OFFSET: String(Number(webPort) - BASE_WEB_PORT) };
  const ptyFixture = yield* path.fromFileUrl(new URL("./pty-startup-fixture.cjs", import.meta.url));
  const server = yield* start({
    cwd: checkout,
    command: node,
    args: [
      "--require",
      ptyFixture,
      "apps/server/src/bin.ts",
      "serve",
      "--base-dir",
      input.home,
      "--host",
      host,
      ...ports,
    ],
    env: {
      ...webEnv,
      COOP_CODE_NO_BROWSER: "1",
      COOP_CODE_TELEMETRY_ENABLED: "false",
      COOP_CODE_DEV_ALLOWED_ORIGINS: origin,
      // Makes the startup pairing link reusable, so every test can sign in with it.
      COOP_CODE_DEV_AUTH_TOKEN: credential,
    },
    onLine: (line) =>
      line.includes(credential) || /pairingUrl:|Pairing URL:|^Token:/i.test(line)
        ? Effect.void
        : Console.log(line),
  });
  const web = yield* start({
    cwd: checkout,
    command: node,
    args: devRunner("dev:web", [...ports, "--", "--host", host]),
    env: webEnv,
    onLine: Console.log,
  });
  // A web server that came up on another loopback address would leave e2e waiting out its
  // whole startup timeout; say so at once instead.
  const boundElsewhere = Effect.gen(function* () {
    const elsewhere = host === "::1" ? "127.0.0.1" : "::1";
    if (yield* net.hasListenerOnHost(Number(webPort), host)) return yield* Effect.never;
    if (!(yield* net.hasListenerOnHost(Number(webPort), elsewhere))) {
      return yield* new ScenarioError({ message: "The web server is not listening yet." });
    }
    yield* Console.error(
      `The web server listens on ${elsewhere}:${webPort}, not on ${host}: it ignored --host.`,
    );
    return 1;
  }).pipe(
    Effect.retry({
      schedule: Schedule.spaced("1 second"),
      while: (error) => error._tag === "ScenarioError",
    }),
  );
  return yield* Effect.raceAll([server.exitCode, web.exitCode, boundElsewhere]);
});

const command = Command.make(
  "start-app",
  {
    surface: Argument.Literals("surface", ["web"]).pipe(
      Argument.withDescription("Start the server and Vite."),
    ),
    home: Argument.String("coop-home").pipe(
      Argument.withDescription("Co-op Code home to recreate."),
    ),
    ports: Argument.String("port").pipe(
      Argument.withDescription("<host> <web-port>."),
      Argument.variadic(),
    ),
  },
  (input) =>
    startApp(input).pipe(
      Effect.flatMap((exitCode) =>
        Effect.sync(() => {
          process.exitCode = Number(exitCode) || 1;
        }),
      ),
    ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide([NodeServices.layer, NodeCrypto.layer, NetService.layer]),
    NodeRuntime.runMain,
  );
}
