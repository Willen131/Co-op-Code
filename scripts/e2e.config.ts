// Scenarios: e2e tests that run against the real dev stack. See docs/operations/scenarios.md.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { web } from "@e2e-dev/web";
import * as HostProcess from "@coop-code/shared/HostProcess";
import type { E2EConfig } from "e2e";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

// e2e loads this module for its values, so the paths and the host are resolved once, here.
const resolved = await Effect.gen(function* () {
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const scripts = yield* path.fromFileUrl(new URL(".", import.meta.url));
  const home = path.resolve(scripts, "../.coop-code/scenarios");
  return {
    node: yield* HostProcess.ExecutablePath,
    windows: yield* HostProcess.isWindows,
    scripts,
    /** The checkout whose app runs. `prove-scenario.ts` points it at a base or head worktree. */
    appDir: path.resolve(scripts, env.COOP_CODE_SCENARIO_APP_DIR ?? ".."),
    home,
    startApp: path.join(scripts, "scenarios/start-app.ts"),
    // e2e gives the app only PATH, HOME and the temp directory. A scenario that needs more names
    // it here: exact names or prefixes ending in `*`, separated by commas.
    inheritEnv: (env.COOP_CODE_SCENARIO_INHERIT_ENV ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== ""),
  };
}).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);

export const APP_DIR = resolved.appDir;
export const WINDOWS = resolved.windows;
/** Coop homes only scenarios use, recreated on every run. `.coop-code` is gitignored. */
export const COOP_CODE_HOME = resolved.home;
const startApp = resolved.startApp;
/**
 * The one address e2e opens the web app at and the app is told to bind. Never `localhost`: the
 * runner and the app can resolve that name to different addresses.
 */
const LOOPBACK = "127.0.0.1";

export default {
  tests: "scenarios/**/*.e2e.ts",
  targets: [
    {
      name: "web",
      engine: web({
        viewport: { width: 1280, height: 800 },
        initScripts: [
          () => {
            if (location.hostname !== "127.0.0.1" || location.pathname !== "/pair") return;
            const key = "coop:client-settings:v1";
            if (localStorage.getItem(key) === null) {
              localStorage.setItem(key, JSON.stringify({ language: "en" }));
            }
          },
        ],
      }),
      app: {
        url: `http://${LOOPBACK}:0`,
        // Lets a scenario put an image on the clipboard for a real keyboard paste.
        permissions: { "clipboard-write": "grant" },
        // Vite answers before the server does; this path is proxied to the server.
        readyUrl: `http://${LOOPBACK}:{port}/.well-known/coop/environment`,
        command: {
          executable: resolved.windows ? "powershell.exe" : resolved.node,
          args: [
            ...(resolved.windows
              ? [
                  "-NoProfile",
                  "-NonInteractive",
                  "-ExecutionPolicy",
                  "RemoteSigned",
                  "-File",
                  resolved.scripts + "/scenarios/start-app.windows.ps1",
                  resolved.node,
                ]
              : []),
            startApp,
            "web",
            COOP_CODE_HOME,
            LOOPBACK,
            "{port}",
          ],
          cwd: APP_DIR,
          // PowerShell uses PATHEXT even when invoking an absolute node.exe path.
          inheritEnv: resolved.windows
            ? ["PATHEXT", "SystemDrive", ...resolved.inheritEnv]
            : resolved.inheritEnv,
          startupTimeout: 300_000,
          log: ".e2e/app.log",
        },
      },
    },
  ],
  // One server holds every test's state, and a dev stack is heavy.
  workers: 1,
  timeout: 300_000,
  assertionTimeout: 15_000,
  video: "on",
  trace: "on",
  reporters: ["list", "markdown"],
} satisfies E2EConfig;
