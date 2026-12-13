import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EDITORS, REMOTE_CAPABLE_EDITOR_IDS } from "@coop-code/contracts";
import { resolveEditorCommand } from "@coop-code/shared/editor";
import * as HostProcess from "@coop-code/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";
import type * as Electron from "electron";
import * as NodeEvents from "node:events";

const { focusedWebContents, ownerWindow, allContents, fromPartition, netRequest } = vi.hoisted(
  () => ({
    focusedWebContents: vi.fn(),
    ownerWindow: vi.fn(),
    allContents: vi.fn(),
    fromPartition: vi.fn(),
    netRequest: vi.fn(),
  }),
);
vi.mock("electron", () => ({
  webContents: { getFocusedWebContents: focusedWebContents, getAllWebContents: allContents },
  session: { fromPartition },
  BrowserWindow: { fromWebContents: ownerWindow },
  net: { request: netRequest },
}));

import * as DesktopBackendConfiguration from "../../backend/DesktopBackendConfiguration.ts";
import * as DesktopBackendManager from "../../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopConfig from "../../app/DesktopConfig.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopWslEnvironment from "../../wsl/DesktopWslEnvironment.ts";
import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import {
  clearChatSiteData,
  getLocalEnvironmentBootstraps,
  pickFolder,
  pickProjectFavicon,
  probeRemoteEditors,
  readMedia,
  syncHtmlFullscreen,
  toLocalBackendPath,
} from "./window.ts";

it.effect("clears Chat storage after the last guest closes", () =>
  Effect.gen(function* () {
    const closing = Promise.withResolvers<void>();
    const session = { clearStorageData: vi.fn(), cookies: { flushStore: vi.fn() } };
    const guest = Object.assign(new NodeEvents.EventEmitter(), {
      session,
      isDestroyed: () => false,
      close: () => closing.resolve(),
    });
    fromPartition.mockReturnValueOnce(session);
    allContents.mockReturnValueOnce([guest]);
    const result = yield* clearChatSiteData.handler(undefined).pipe(Effect.forkChild);
    yield* Effect.promise(() => closing.promise);
    assert.lengthOf(session.clearStorageData.mock.calls, 0);
    guest.emit("destroyed");
    yield* Fiber.join(result);
    assert.lengthOf(session.clearStorageData.mock.calls, 1);
    assert.lengthOf(session.cookies.flushStore.mock.calls, 1);
  }),
);

const readyWslConfig: DesktopBackendManager.DesktopBackendStartConfig = {
  executablePath: "wsl.exe",
  args: ["-d", "Ubuntu", "--", "node", "/app/bin.mjs"],
  entryPath: "/app/bin.mjs",
  cwd: "/app",
  env: {},
  extendEnv: false,
  bootstrap: {
    mode: "desktop",
    noBrowser: true,
    port: 3774,
    host: "0.0.0.0",
    desktopBootstrapToken: "bootstrap-token",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  },
  bootstrapDelivery: "stdin",
  httpBaseUrl: new URL("http://127.0.0.1:3774"),
  captureOutput: true,
  preflightFailure: Option.none(),
  runningDistro: "Ubuntu",
};

const defaultWslInstance: DesktopBackendManager.DesktopBackendInstance = {
  id: DesktopBackendManager.BackendInstanceId("wsl:default"),
  label: Effect.succeed("WSL (default distro)"),
  start: Effect.void,
  stop: () => Effect.void,
  currentConfig: Effect.succeedSome(readyWslConfig),
  snapshot: Effect.succeed({
    desiredRunning: true,
    ready: true,
    activePid: Option.some(123),
    restartAttempt: 0,
    restartScheduled: false,
  }),
  waitForReady: () => Effect.succeed(true),
};

const backendConfigurationLayer = Layer.succeed(
  DesktopBackendConfiguration.DesktopBackendConfiguration,
  {
    resolvePrimary: Effect.die("unexpected resolvePrimary"),
    resolvePrimaryLabel: Effect.succeed("Windows"),
    resolveWsl: () => Effect.die("unexpected resolveWsl"),
    currentBootstrapToken: Effect.succeed("current-window-token"),
  } satisfies DesktopBackendConfiguration.DesktopBackendConfiguration["Service"],
);

const bootstrapsLayer = (instances: ReadonlyArray<DesktopBackendManager.DesktopBackendInstance>) =>
  Layer.merge(DesktopBackendPool.layerTest([...instances]), backendConfigurationLayer);

describe("getLocalEnvironmentBootstraps", () => {
  it.effect("hands out the current window's token to a backend launched with the secret", () =>
    Effect.gen(function* () {
      const result = yield* getLocalEnvironmentBootstraps.handler();

      assert.deepEqual(result, [
        {
          id: "wsl:default",
          label: "WSL (Ubuntu)",
          runningDistro: "Ubuntu",
          httpBaseUrl: "http://127.0.0.1:3774/",
          wsBaseUrl: "ws://127.0.0.1:3774/",
          bootstrapToken: "current-window-token",
        },
      ]);
    }).pipe(
      Effect.provide(
        bootstrapsLayer([
          {
            ...defaultWslInstance,
            currentConfig: Effect.succeedSome({
              ...readyWslConfig,
              bootstrap: {
                ...readyWslConfig.bootstrap,
                desktopBootstrapSecret: "desktop-secret",
              },
            }),
          },
        ]),
      ),
    ),
  );

  it.effect("publishes a pending bootstrap only while a transient retry is scheduled", () => {
    const retryingConfig: DesktopBackendManager.DesktopBackendStartConfig = {
      ...readyWslConfig,
      preflightFailure: Option.some({
        reason: "WSL probe timed out",
        fatal: false,
        retryLimit: 12,
      }),
    };
    const retryingInstance: DesktopBackendManager.DesktopBackendInstance = {
      ...defaultWslInstance,
      currentConfig: Effect.succeedSome(retryingConfig),
      snapshot: Effect.succeed({
        desiredRunning: true,
        ready: false,
        activePid: Option.none(),
        restartAttempt: 2,
        restartScheduled: true,
      }),
    };

    return Effect.gen(function* () {
      const result = yield* getLocalEnvironmentBootstraps.handler();
      assert.deepEqual(result, [
        {
          id: "wsl:default",
          label: "WSL (default distro)",
          runningDistro: null,
          httpBaseUrl: null,
          wsBaseUrl: null,
        },
      ]);
    }).pipe(Effect.provide(bootstrapsLayer([retryingInstance])));
  });

  it.effect("omits a bounded transient bootstrap after retries stop", () => {
    const stoppedInstance: DesktopBackendManager.DesktopBackendInstance = {
      ...defaultWslInstance,
      currentConfig: Effect.succeedSome({
        ...readyWslConfig,
        preflightFailure: Option.some({
          reason: "WSL probe timed out",
          fatal: false,
          retryLimit: 12,
        }),
      }),
      snapshot: Effect.succeed({
        desiredRunning: false,
        ready: false,
        activePid: Option.none(),
        restartAttempt: 12,
        restartScheduled: false,
      }),
    };

    return Effect.gen(function* () {
      const result = yield* getLocalEnvironmentBootstraps.handler();
      assert.deepEqual(result, []);
    }).pipe(Effect.provide(bootstrapsLayer([stoppedInstance])));
  });
});

describe("pickFolder", () => {
  it.effect("keeps a folder from another WSL distro qualified for the caller", () =>
    Effect.gen(function* () {
      const pick = (folder: string) =>
        pickFolder.handler({ targetEnvironmentId: "wsl:default" }).pipe(
          Effect.provide(
            Layer.mock(ElectronDialog.ElectronDialog)({
              pickFolder: () => Effect.succeedSome(folder),
            }),
          ),
        );
      assert.strictEqual(yield* pick("\\\\wsl.localhost\\Ubuntu\\home\\me\\repo"), "/home/me/repo");
      const debianFolder = "\\\\wsl.localhost\\Debian\\home\\me\\repo";
      assert.strictEqual(yield* pick(debianFolder), debianFolder);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          DesktopEnvironment.layer({
            dirname: "/repo/apps/desktop",
            homeDirectory: "/profile",
            platform: "win32",
            processArch: "x64",
            appVersion: "0.0.0",
            appPath: "/repo",
            isPackaged: false,
            resourcesPath: "/repo/resources",
            runningUnderArm64Translation: false,
          }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({})))),
          Layer.mock(ElectronWindow.ElectronWindow)({ focusedMainOrFirst: Effect.succeedNone }),
          DesktopAppSettings.layerTest(),
          DesktopWslEnvironment.layerTest({
            distros: [{ name: "Ubuntu", isDefault: true, version: 2 }],
          }),
        ),
      ),
    ),
  );
});

describe("toLocalBackendPath", () => {
  const { runningDistro: _, ...windowsConfig } = readyWslConfig;
  it.effect("converts paths through wslpath only for backends running in WSL", () =>
    Effect.gen(function* () {
      const convert = (backendId: string, path = "C:\\Users\\me\\project") =>
        toLocalBackendPath.handler({ backendId, path });
      assert.strictEqual(yield* convert("primary"), "C:\\Users\\me\\project");
      assert.strictEqual(yield* convert("wsl:default"), "/drives/c/Users/me/project");
      assert.strictEqual(yield* convert("wsl:missing"), null);
      assert.strictEqual(
        yield* convert("wsl:default", "\\\\wsl.localhost\\ubuntu\\home\\me\\repo"),
        "/home/me/repo",
      );
      assert.strictEqual(yield* convert("wsl:default", "\\\\wsl$\\Debian\\home\\me\\repo"), null);
      assert.strictEqual(
        yield* convert("primary", "\\\\wsl$\\Debian\\home\\me\\repo"),
        "\\\\wsl$\\Debian\\home\\me\\repo",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          DesktopBackendPool.layerTest([
            {
              ...defaultWslInstance,
              id: DesktopBackendManager.BackendInstanceId("primary"),
              currentConfig: Effect.succeedSome(windowsConfig),
            },
            defaultWslInstance,
          ]),
          DesktopWslEnvironment.layerTest({
            windowsToWslPath: (distro, windowsPath) =>
              distro === "Ubuntu" && windowsPath === "C:\\Users\\me\\project"
                ? Option.some("/drives/c/Users/me/project")
                : Option.none(),
          }),
        ),
      ),
    ),
  );
});

describe("readMedia", () => {
  type FakeRequest = NodeEvents.EventEmitter & {
    abort: ReturnType<typeof vi.fn>;
    followRedirect: ReturnType<typeof vi.fn>;
    end: () => void;
  };

  const makeRequest = (
    onEnd: (req: FakeRequest, isAborted: () => boolean) => void,
  ): FakeRequest => {
    let aborted = false;
    const req = Object.assign(new NodeEvents.EventEmitter(), {
      abort: vi.fn(() => {
        aborted = true;
        req.emit("abort");
      }),
      followRedirect: vi.fn(),
      end: () => {
        queueMicrotask(() => onEnd(req, () => aborted));
      },
    });
    return req;
  };

  const emitResponse = (
    req: FakeRequest,
    statusCode: number,
    headers: Record<string, string | string[]>,
    body?: Uint8Array,
  ) => {
    const res = Object.assign(new NodeEvents.EventEmitter(), { statusCode, headers });
    req.emit("response", res);
    if (body) res.emit("data", Buffer.from(body));
    res.emit("end");
  };

  it.effect("reads http(s) media, validates redirects, and aborts oversized streams", () =>
    Effect.gen(function* () {
      const mib = Buffer.alloc(1024 * 1024);
      let hugeChunks = 0;
      let hugeReq: FakeRequest | undefined;
      const requests: Array<{
        options: Electron.ClientRequestConstructorOptions;
        req: FakeRequest;
      }> = [];
      const session = {} as Electron.Session;

      netRequest.mockImplementation((options: Electron.ClientRequestConstructorOptions) => {
        const url = options.url ?? "";
        const req = makeRequest((current, isAborted) => {
          if (url.endsWith("/missing.png")) {
            emitResponse(current, 404, { "content-type": "text/plain;charset=UTF-8" });
          } else if (url.endsWith("/small.png")) {
            emitResponse(current, 200, {}, new Uint8Array([1, 2]));
          } else if (url.endsWith("/to-file")) {
            current.emit("redirect", 302, "GET", "file:///etc/passwd", {
              location: ["file:///etc/passwd"],
            });
          } else if (url.endsWith("/same-origin-redirect")) {
            current.emit("redirect", 302, "GET", "https://example.com/small.png", {
              location: ["/small.png"],
            });
          } else if (url.endsWith("/cdn-redirect")) {
            current.emit("redirect", 307, "GET", "https://cdn.example.net/asset.png", {
              location: ["https://cdn.example.net/asset.png"],
            });
          } else if (url === "https://cdn.example.net/asset.png") {
            emitResponse(current, 200, { "content-type": "image/png" }, new Uint8Array([3, 4]));
          } else if (url.endsWith("/bounce-out")) {
            current.emit("redirect", 302, "GET", "https://cdn.example.net/bounce-back", {
              location: ["https://cdn.example.net/bounce-back"],
            });
          } else if (url === "https://cdn.example.net/bounce-back") {
            current.emit("redirect", 302, "GET", "https://example.com/small.png", {
              location: ["https://example.com/small.png"],
            });
          } else if (url.includes("/hop5-")) {
            const hop = Number(url.slice(url.lastIndexOf("-") + 1));
            if (hop < 5) {
              current.emit("redirect", 302, "GET", `https://example.com/hop5-${hop + 1}`, {
                location: [`/hop5-${hop + 1}`],
              });
            } else {
              emitResponse(current, 200, { "content-type": "image/png" }, new Uint8Array([5, 6]));
            }
          } else if (url.includes("/loop-")) {
            const hop = Number(url.slice(url.lastIndexOf("-") + 1));
            current.emit("redirect", 302, "GET", `https://example.com/loop-${hop + 1}`, {
              location: [`/loop-${hop + 1}`],
            });
          } else if (url.endsWith("/no-location")) {
            emitResponse(current, 302, {});
          } else if (url.endsWith("/empty-redirect")) {
            current.emit("redirect", 302, "GET", "   ", {});
          } else if (url.endsWith("/opaque-zero")) {
            emitResponse(current, 0, {});
          } else if (url.endsWith("/response-to-data")) {
            emitResponse(current, 302, { location: "data:image/png;base64,AA==" });
          } else if (url.endsWith("/aborted")) {
            const res = Object.assign(new NodeEvents.EventEmitter(), {
              statusCode: 200,
              headers: { "content-type": "image/png" },
            });
            current.emit("response", res);
            res.emit("data", Buffer.from([1]));
            res.emit("aborted");
          } else {
            hugeReq = current;
            const res = Object.assign(new NodeEvents.EventEmitter(), {
              statusCode: 200,
              headers: {},
            });
            current.emit("response", res);
            for (let i = 0; i < 300 && !isAborted(); i++) {
              hugeChunks++;
              res.emit("data", mib);
            }
            if (!isAborted()) res.emit("end");
          }
        });
        requests.push({ options, req });
        return req;
      });

      const main = {
        webContents: { id: 1, session },
      } as unknown as Electron.BrowserWindow;
      const read = (url: string, senderId: number) =>
        readMedia
          .handler(url, { sender: { id: senderId } })
          .pipe(
            Effect.provide(
              Layer.mock(ElectronWindow.ElectronWindow)({ main: Effect.succeedSome(main) }),
            ),
          );
      const resetCalls = () => {
        netRequest.mockClear();
        requests.length = 0;
      };
      const callSummary = () =>
        requests.map(({ options }) => [
          options.url,
          options.session === session,
          options.credentials,
          options.redirect,
        ]);

      assert.strictEqual(yield* read("https://example.com/a.png", 2), null);
      assert.strictEqual(yield* read("file:///etc/passwd", 1), null);
      assert.strictEqual(requests.length, 0);

      assert.deepEqual(yield* read("https://example.com/small.png", 1), {
        status: 200,
        mimeType: "",
        data: Buffer.from([1, 2]),
      });
      assert.deepEqual(yield* read("https://example.com/missing.png", 1), {
        status: 404,
        mimeType: "text/plain;charset=UTF-8",
        data: new Uint8Array(),
      });

      resetCalls();
      assert.strictEqual(yield* read("https://example.com/to-file", 1), null);
      assert.strictEqual(requests.length, 1);
      assert.strictEqual(requests[0]!.req.followRedirect.mock.calls.length, 0);
      assert.strictEqual(requests[0]!.req.abort.mock.calls.length, 1);

      resetCalls();
      assert.deepEqual(yield* read("https://example.com/same-origin-redirect", 1), {
        status: 200,
        mimeType: "",
        data: Buffer.from([1, 2]),
      });
      assert.deepEqual(callSummary(), [
        ["https://example.com/same-origin-redirect", true, "include", "manual"],
        ["https://example.com/small.png", true, "include", "manual"],
      ]);

      resetCalls();
      assert.deepEqual(yield* read("https://example.com/cdn-redirect", 1), {
        status: 200,
        mimeType: "image/png",
        data: Buffer.from([3, 4]),
      });
      assert.deepEqual(callSummary(), [
        ["https://example.com/cdn-redirect", true, "include", "manual"],
        ["https://cdn.example.net/asset.png", true, "omit", "manual"],
      ]);

      resetCalls();
      assert.deepEqual(yield* read("https://example.com/bounce-out", 1), {
        status: 200,
        mimeType: "",
        data: Buffer.from([1, 2]),
      });
      assert.deepEqual(callSummary(), [
        ["https://example.com/bounce-out", true, "include", "manual"],
        ["https://cdn.example.net/bounce-back", true, "omit", "manual"],
        ["https://example.com/small.png", true, "omit", "manual"],
      ]);

      resetCalls();
      assert.deepEqual(yield* read("https://example.com/hop5-0", 1), {
        status: 200,
        mimeType: "image/png",
        data: Buffer.from([5, 6]),
      });
      assert.strictEqual(requests.length, 6);

      resetCalls();
      assert.strictEqual(yield* read("https://example.com/loop-0", 1), null);
      assert.strictEqual(requests.length, 6);

      for (const blockedUrl of [
        "https://example.com/no-location",
        "https://example.com/empty-redirect",
        "https://example.com/opaque-zero",
        "https://example.com/response-to-data",
        "https://example.com/aborted",
      ]) {
        resetCalls();
        assert.strictEqual(yield* read(blockedUrl, 1), null);
        assert.strictEqual(requests.length, 1);
      }

      assert.deepEqual(yield* read("https://example.com/huge.mp4", 1), {
        status: 413,
        mimeType: "",
        data: new Uint8Array(),
      });
      assert.strictEqual(hugeChunks, 257);
      assert.strictEqual(hugeReq?.abort.mock.calls.length, 1);
    }),
  );
});

describe("pickProjectFavicon", () => {
  const pickerLayer = (
    pickFiles: () => Effect.Effect<Array<string>>,
    settings?: DesktopAppSettings.DesktopSettings,
  ) =>
    Layer.mergeAll(
      Layer.mock(ElectronDialog.ElectronDialog)({ pickFiles }),
      Layer.mock(ElectronWindow.ElectronWindow)({
        focusedMainOrFirst: Effect.succeedNone,
      }),
      DesktopAppSettings.layerTest(settings),
    );

  it.effect("opens a single-image picker from the project directory", () =>
    Effect.gen(function* () {
      const pickFiles = vi.fn(() => Effect.succeed(["/pictures/icon.png"]));
      const result = yield* pickProjectFavicon
        .handler("/project")
        .pipe(Effect.provide(pickerLayer(pickFiles)));

      assert.strictEqual(result, "/pictures/icon.png");
      assert.deepEqual(pickFiles.mock.calls, [
        [
          {
            owner: Option.none(),
            defaultPath: Option.some("/project"),
            multiple: false,
            filters: [
              {
                name: "Images",
                extensions: [
                  "avif",
                  "bmp",
                  "gif",
                  "ico",
                  "heic",
                  "heif",
                  "jpeg",
                  "jpg",
                  "png",
                  "svg",
                  "tif",
                  "tiff",
                  "webp",
                  "icns",
                ],
              },
            ],
          },
        ],
      ]);
    }),
  );

  it.effect("does not open a picker while the local environment is off", () =>
    Effect.gen(function* () {
      const pickFiles = vi.fn(() => Effect.succeed(["/pictures/icon.png"]));
      const result = yield* pickProjectFavicon.handler("/project").pipe(
        Effect.provide(
          pickerLayer(pickFiles, {
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            localEnvironmentEnabled: false,
          }),
        ),
      );

      assert.strictEqual(result, null);
      assert.strictEqual(pickFiles.mock.calls.length, 0);
    }),
  );
});

describe("syncHtmlFullscreen", () => {
  const fullscreenWindow = (fullscreen: boolean, { animatedExit = false } = {}) => {
    let current = fullscreen;
    let exiting = false;
    const queued: boolean[] = [];
    const leaveListeners: Array<() => void> = [];
    const leave = () => {
      current = false;
      for (const listener of leaveListeners) listener();
    };
    // Like macOS, an animated exit keeps reporting fullscreen and queues requests until it ends.
    const setFullScreen = vi.fn((next: boolean) => {
      if (exiting) queued.push(next);
      else if (next) current = true;
      else if (!current) return;
      else if (animatedExit) exiting = true;
      else leave();
    });
    const finishExit = () => {
      exiting = false;
      leave();
      for (const next of queued.splice(0)) setFullScreen(next);
    };
    const window = {
      webContents: { id: 1 },
      isDestroyed: () => false,
      isFullScreen: () => current,
      setFullScreen,
      on: (event: string, listener: () => void) => {
        if (event === "leave-full-screen") leaveListeners.push(listener);
      },
    } as unknown as Electron.BrowserWindow;
    const layer = Layer.mock(ElectronWindow.ElectronWindow)({ main: Effect.succeedSome(window) });
    return { window, setFullScreen, finishExit, layer };
  };
  const fromMainRenderer = { sender: { id: 1 } };

  it.effect("takes the screen for the app's own fullscreen element and gives it back", () => {
    const { window, layer } = fullscreenWindow(false);
    return Effect.gen(function* () {
      yield* syncHtmlFullscreen.handler(true, fromMainRenderer);
      assert.isTrue(window.isFullScreen());

      yield* syncHtmlFullscreen.handler(false, fromMainRenderer);
      assert.isFalse(window.isFullScreen());
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps a window the user had already made fullscreen", () => {
    const { window, setFullScreen, layer } = fullscreenWindow(true);
    return Effect.gen(function* () {
      yield* syncHtmlFullscreen.handler(true, fromMainRenderer);
      yield* syncHtmlFullscreen.handler(false, fromMainRenderer);

      assert.isTrue(window.isFullScreen());
      assert.strictEqual(setFullScreen.mock.calls.length, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("hands the window back once the user leaves OS fullscreen during playback", () => {
    const { window, layer } = fullscreenWindow(false);
    return Effect.gen(function* () {
      yield* syncHtmlFullscreen.handler(true, fromMainRenderer);
      window.setFullScreen(false);
      window.setFullScreen(true);
      yield* syncHtmlFullscreen.handler(false, fromMainRenderer);

      assert.isTrue(window.isFullScreen());
    }).pipe(Effect.provide(layer));
  });

  it.effect("takes the screen again when the video returns during an animated exit", () => {
    const { window, finishExit, layer } = fullscreenWindow(false, { animatedExit: true });
    return Effect.gen(function* () {
      yield* syncHtmlFullscreen.handler(true, fromMainRenderer);
      yield* syncHtmlFullscreen.handler(false, fromMainRenderer);
      yield* syncHtmlFullscreen.handler(true, fromMainRenderer);
      finishExit();
      assert.isTrue(window.isFullScreen());

      yield* syncHtmlFullscreen.handler(false, fromMainRenderer);
      finishExit();
      assert.isFalse(window.isFullScreen());
    }).pipe(Effect.provide(layer));
  });
});

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "finds remote editors installed without PATH launchers",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "coop-remote-editors-" });
      for (const app of ["Cursor", "Visual Studio Code", "WebStorm"]) {
        const executable = path.join(
          home,
          "Applications",
          `${app}.app`,
          app === "WebStorm" ? "Contents/MacOS/webstorm" : "Contents/Resources/app/bin/code",
        );
        yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
        yield* fs.writeFileString(executable, "#!/bin/sh\n");
        yield* fs.chmod(executable, 0o755);
      }
      const editors = yield* probeRemoteEditors.handler(undefined).pipe(
        Effect.provideService(HostProcess.Environment, {
          HOME: home,
          PATH: path.join(home, "empty"),
        }),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      assert.include(editors, "cursor");
      assert.include(editors, "vscode");
      assert.include(editors, "webstorm");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

describe("probeRemoteEditors PATH scan", () => {
  const platform = HostProcess.Platform.defaultValue();
  const launcherName = (command: string) => (platform === "win32" ? `${command}.cmd` : command);

  const makeFakePath = Effect.fnUntraced(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "coop-probe-path-" });
    const dirs = ["a", "b", "c", "d"].map((name) => path.join(root, name));
    for (const dir of dirs) yield* fs.makeDirectory(dir, { recursive: true });
    // Launchers in different PATH directories, deliberately not in REMOTE_CAPABLE_EDITOR_IDS order.
    for (const [dir, command] of [
      [dirs[2]!, "webstorm"],
      [dirs[0]!, "cursor"],
      [dirs[3]!, "code"],
      [dirs[1]!, "zeditor"],
    ] as const) {
      const file = path.join(dir, launcherName(command));
      yield* fs.writeFileString(file, "#!/bin/sh\n");
      if (platform !== "win32") yield* fs.chmod(file, 0o755);
    }
    return {
      root,
      env: {
        HOME: root,
        USERPROFILE: root,
        PATH: dirs.join(platform === "win32" ? ";" : ":"),
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      },
    };
  });

  const countingFileSystem = (counter: { stat: number; reads: Map<string, number> }) =>
    Layer.effect(
      FileSystem.FileSystem,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return FileSystem.FileSystem.of({
          ...fs,
          stat: (target) => {
            counter.stat += 1;
            return fs.stat(target);
          },
          readDirectory: (target, options) => {
            counter.reads.set(target, (counter.reads.get(target) ?? 0) + 1);
            return fs.readDirectory(target, options);
          },
        });
      }),
    ).pipe(Layer.provideMerge(NodeServices.layer));

  const serialReference = (env: Record<string, string>) =>
    Effect.gen(function* () {
      const available: Array<string> = [];
      for (const editorId of REMOTE_CAPABLE_EDITOR_IDS) {
        const editor = EDITORS.find((candidate) => candidate.id === editorId);
        if (editor && Option.isSome(yield* resolveEditorCommand(editor, env))) {
          available.push(editorId);
        }
      }
      return available;
    });

  it.effect("reads each PATH directory once instead of stat-ing every candidate per editor", () =>
    Effect.gen(function* () {
      const { env: baseEnv } = yield* makeFakePath();
      const delimiter = platform === "win32" ? ";" : ":";
      const uncachedCounter = { stat: 0, reads: new Map<string, number>() };
      const cachedCounter = { stat: 0, reads: new Map<string, number>() };
      const uncachedEnv = { ...baseEnv, PATH: `${baseEnv.PATH}${delimiter}${baseEnv.HOME}x1` };
      const cachedEnv = { ...baseEnv, PATH: `${baseEnv.PATH}${delimiter}${baseEnv.HOME}x2` };
      const uncached = yield* serialReference(uncachedEnv).pipe(
        Effect.provide(countingFileSystem(uncachedCounter)),
      );
      const cached = yield* probeRemoteEditors
        .handler(undefined)
        .pipe(
          Effect.provideService(HostProcess.Environment, cachedEnv),
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provide(countingFileSystem(cachedCounter)),
        );
      // The host can add editors from app folders the fixture can't redirect (e.g. /Applications).
      const fixtureEditors = ["cursor", "vscode", "zed", "webstorm"];
      assert.deepStrictEqual(
        uncached.filter((id) => fixtureEditors.includes(id)),
        fixtureEditors,
      );
      assert.deepStrictEqual(cached, uncached);
      assert.isAbove(uncachedCounter.stat, 0);
      // On every platform the probe lists each PATH directory at most once. Only PATH entries count:
      // resolveEditorCommand also reads app folders such as /Applications on macOS.
      const pathReads = cachedEnv.PATH.split(delimiter)
        .filter((entry) => entry.length > 0)
        .map((entry) => cachedCounter.reads.get(entry) ?? 0);
      assert.isAbove(Math.max(...pathReads), 0);
      assert.isAtMost(Math.max(...pathReads), 1);
      // Without the listings, Windows stats every PATH entry x PATHEXT candidate for each editor;
      // elsewhere there is no PATHEXT, so the stat count is about the same either way.
      if (platform === "win32") {
        assert.isBelow(cachedCounter.stat, uncachedCounter.stat / 2);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
