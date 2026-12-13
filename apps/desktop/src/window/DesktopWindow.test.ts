import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import { DesktopSnapShotId } from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as Electron from "electron";
import { vi } from "vite-plus/test";

vi.mock("electron", async (importOriginal) => ({
  ...(await importOriginal<typeof import("electron")>()),
  webContents: { getFocusedWebContents: vi.fn() },
  session: {
    fromPartition: vi.fn(() => ({
      getUserAgent: vi.fn(() => "Mozilla/5.0 Electron/41.5.0 coop/1.2.3"),
      setPermissionCheckHandler: vi.fn(),
      setPermissionRequestHandler: vi.fn(),
      setUserAgent: vi.fn(),
    })),
  },
  screen: {
    getPrimaryDisplay: () => ({
      scaleFactor: 1.25,
      size: { width: 2048, height: 1152 },
      workArea: { x: 0, y: 0, width: 1920, height: 1080 },
      workAreaSize: { width: 1920, height: 1080 },
    }),
    getDisplayMatching: () => ({
      scaleFactor: 1.25,
      size: { width: 2048, height: 1152 },
      workArea: { x: 0, y: 0, width: 1920, height: 1080 },
      workAreaSize: { width: 1920, height: 1080 },
    }),
    getAllDisplays: vi.fn(() => [
      {
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      },
    ]),
  },
}));

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopPrimaryPaste from "../app/DesktopPrimaryPaste.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  CHAT_ZOOM_CHANGED_CHANNEL,
  CHAT_ZOOM_CHANNEL,
  MENU_ACTION_CHANNEL,
  SET_CHAT_WORKSPACE_CHANNEL,
  SNAP_SHOT_EVENT_CHANNEL,
} from "../ipc/channels.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopWindow from "./DesktopWindow.ts";
import {
  PASSKEY_BRIDGE_ARGUMENT,
  PRIMARY_PASTE_DISABLED_ARGUMENT,
} from "../preview/GuestProtocol.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";

const environmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: false,
  resourcesPath: "/repo/resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

function makeFakeBrowserWindow(id = 1) {
  const windowListeners = new Map<string, (...args: readonly unknown[]) => void>();
  const webContentsListeners = new Map<string, (...args: readonly unknown[]) => void>();
  let zoomLevel = 0;
  const webContents = {
    id,
    mainFrame: { url: "coop-code-dev://app/" },
    session: {
      setPermissionRequestHandler: vi.fn(),
      availableSpellCheckerLanguages: ["en-GB", "en-US"],
      getSpellCheckerLanguages: vi.fn(() => ["en-US"]),
      setSpellCheckerLanguages: vi.fn(),
      webRequest: {
        onBeforeSendHeaders: vi.fn(),
      },
    },
    executeJavaScript: vi.fn(async () => false),
    copyImageAt: vi.fn(),
    focus: vi.fn(),
    isDestroyed: vi.fn(() => false),
    getURL: vi.fn(() => "coop-code-dev://app/"),
    getZoomLevel: vi.fn(() => zoomLevel),
    getZoomFactor: vi.fn(() => 1.2 ** zoomLevel),
    setZoomLevel: vi.fn((level: number) => {
      zoomLevel = level;
    }),
    isLoadingMainFrame: vi.fn(() => false),
    navigationHistory: {
      canGoBack: vi.fn(() => true),
      canGoForward: vi.fn(() => true),
      goBack: vi.fn(),
      goForward: vi.fn(),
    },
    on: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      webContentsListeners.set(eventName, listener);
    }),
    once: vi.fn<(eventName: string, listener: (...args: readonly unknown[]) => void) => void>(),
    openDevTools: vi.fn(),
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
    replaceMisspelling: vi.fn(),
    send: vi.fn(),
    setBackgroundThrottling: vi.fn(),
    setIgnoreMenuShortcuts: vi.fn(),
    setZoomMode: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    toggleDevTools: vi.fn(),
  };

  const window = {
    close: vi.fn(),
    destroy: vi.fn(),
    focus: vi.fn(),
    getBackgroundColor: vi.fn(() => "#111111"),
    getBounds: vi.fn(() => ({ x: 0, y: 0, width: 1100, height: 780 })),
    setBounds: vi.fn(),
    getNormalBounds: vi.fn(() => ({ x: 0, y: 0, width: 1100, height: 780 })),
    isDestroyed: vi.fn(() => false),
    isFocused: vi.fn(() => true),
    isFullScreen: vi.fn(() => false),
    isMaximized: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    loadURL: vi.fn(() => Promise.resolve()),
    maximize: vi.fn(),
    on: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      windowListeners.set(eventName, listener);
    }),
    once: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      windowListeners.set(eventName, listener);
    }),
    restore: vi.fn(),
    setBackgroundColor: vi.fn(),
    setAutoHideCursor: vi.fn(),
    setFullScreen: vi.fn(),
    setOpacity: vi.fn(),
    setTitle: vi.fn(),
    setTitleBarOverlay: vi.fn(),
    setWindowButtonPosition: vi.fn(),
    show: vi.fn(),
    webContents,
  };

  return {
    window: window as unknown as Electron.BrowserWindow,
    destroy: window.destroy,
    focusContents: webContents.focus,
    getBounds: window.getBounds,
    getNormalBounds: window.getNormalBounds,
    isDestroyed: window.isDestroyed,
    isFullScreen: window.isFullScreen,
    isMaximized: window.isMaximized,
    isMinimized: window.isMinimized,
    loadURL: window.loadURL,
    maximize: window.maximize,
    openDevTools: webContents.openDevTools,
    reload: webContents.reload,
    reloadIgnoringCache: webContents.reloadIgnoringCache,
    toggleDevTools: webContents.toggleDevTools,
    navigationHistory: webContents.navigationHistory,
    setIgnoreMenuShortcuts: webContents.setIgnoreMenuShortcuts,
    send: webContents.send,
    setZoomLevel: webContents.setZoomLevel,
    setWindowButtonPosition: window.setWindowButtonPosition,
    setBackgroundThrottling: webContents.setBackgroundThrottling,
    setWindowOpenHandler: webContents.setWindowOpenHandler,
    setAutoHideCursor: window.setAutoHideCursor,
    setFullScreen: window.setFullScreen,
    setOpacity: window.setOpacity,
    webContentsListeners,
    webContentsOnce: webContents.once,
    windowListeners,
  };
}

const layerDesktopClientSettings = Layer.mock(DesktopClientSettings.DesktopClientSettings)({
  get: Effect.succeedNone,
});

const layerElectronApp = Layer.mock(ElectronApp.ElectronApp)({
  quit: Effect.void,
  preferredSystemLanguages: Effect.succeed(["en-US"]),
});

const layerDesktopAssets = Layer.succeed(DesktopAssets.DesktopAssets, {
  iconPaths: Effect.succeed({
    ico: Option.none<string>(),
    icns: Option.none<string>(),
    png: Option.none<string>(),
  }),
  resolveResourcePath: () => Effect.succeed(Option.none<string>()),
} satisfies DesktopAssets.DesktopAssets["Service"]);

const layerDesktopServerExposure = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
  getState: Effect.die("unexpected getState"),
  backendConfig: Effect.succeed({
    port: 3773,
    bindHost: "127.0.0.1",
    httpBaseUrl: new URL("http://127.0.0.1:3773"),
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  }),
  configureFromSettings: () => Effect.die("unexpected configureFromSettings"),
  setMode: () => Effect.die("unexpected setMode"),
  setTailscaleServeEnabled: () => Effect.die("unexpected setTailscaleServeEnabled"),
  getAdvertisedEndpoints: Effect.die("unexpected getAdvertisedEndpoints"),
} satisfies DesktopServerExposure.DesktopServerExposure["Service"]);

const layerElectronMenu = Layer.succeed(ElectronMenu.ElectronMenu, {
  setApplicationMenu: () => Effect.void,
  popupTemplate: () => Effect.void,
  showContextMenu: () => Effect.succeedNone,
} satisfies ElectronMenu.ElectronMenu["Service"]);

const layerElectronTheme = (dark = false) =>
  Layer.succeed(ElectronTheme.ElectronTheme, {
    shouldUseDarkColors: Effect.succeed(dark),
    setSource: () => Effect.void,
    onUpdated: () => Effect.void,
  } satisfies ElectronTheme.ElectronTheme["Service"]);

const layerDesktopEnvironmentFor = (platform: NodeJS.Platform) =>
  DesktopEnvironment.layer({ ...environmentInput, platform }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          COOP_CODE_PORT: "3773",
          VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
        }),
      ),
    ),
  );

const layerDesktopEnvironment = layerDesktopEnvironmentFor(environmentInput.platform);

const desktopWindowBoundsEquivalence = Schema.toEquivalence(
  DesktopAppSettings.DesktopWindowBoundsSchema,
);

function layerTest(input: {
  readonly window: Electron.BrowserWindow;
  readonly createCount: Ref.Ref<number>;
  readonly mainWindow: Ref.Ref<Option.Option<Electron.BrowserWindow>>;
  readonly createdWindowOptions?: Electron.BrowserWindowConstructorOptions[];
  readonly desktopSettings?: DesktopAppSettings.DesktopSettings;
  readonly mainWindowBoundsUpdates?: DesktopAppSettings.DesktopWindowBounds[];
  readonly mainWindowMaximizedUpdates?: boolean[];
  readonly beforeMainWindowBoundsUpdate?: (
    bounds: DesktopAppSettings.DesktopWindowBounds,
  ) => Effect.Effect<void>;
  readonly setPreviewMainWindow?: (window: Electron.BrowserWindow) => Effect.Effect<void>;
  readonly destroyAll?: Effect.Effect<void>;
  readonly onWindowCreate?: Effect.Effect<void>;
  readonly openedExternalUrls?: unknown[];
  readonly onCopyText?: (text: string) => Effect.Effect<void>;
  readonly onPopupTemplate?: (input: ElectronMenu.ElectronMenuTemplateInput) => Effect.Effect<void>;
  readonly previewZoomReapplies?: number[];
  readonly onReveal?: (window: Electron.BrowserWindow) => void;
  readonly focusedWindow?: Electron.BrowserWindow | (() => Electron.BrowserWindow);
  readonly fallbackWindow?: Electron.BrowserWindow;
  readonly platform?: NodeJS.Platform;
  readonly darkAppearance?: boolean;
  readonly appearanceWindows?: ReadonlyArray<{
    readonly window: Electron.BrowserWindow;
    readonly titleBarOverlay: boolean;
  }>;
  readonly primaryPasteEnabled?: boolean;
  readonly previewPasskeyBridgeEnabled?: boolean;
}) {
  let desktopSettings = input.desktopSettings ?? DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS;
  const layerDesktopAppSettings = Layer.succeed(DesktopAppSettings.DesktopAppSettings, {
    get: Effect.sync(() => desktopSettings),
    load: Effect.sync(() => desktopSettings),
    setMainWindowBounds: (bounds, isMaximized) =>
      Effect.gen(function* () {
        if (input.beforeMainWindowBoundsUpdate) {
          yield* input.beforeMainWindowBoundsUpdate(bounds);
        }
        const changed =
          desktopSettings.mainWindowBounds === null ||
          !desktopWindowBoundsEquivalence(desktopSettings.mainWindowBounds, bounds) ||
          desktopSettings.mainWindowMaximized !== isMaximized;
        if (changed) {
          desktopSettings = {
            ...desktopSettings,
            mainWindowBounds: bounds,
            mainWindowMaximized: isMaximized,
          };
          input.mainWindowBoundsUpdates?.push(bounds);
          input.mainWindowMaximizedUpdates?.push(isMaximized);
        }
        return { settings: desktopSettings, changed };
      }),
    setServerExposureMode: () => Effect.die("unexpected server exposure update"),
    setTailscaleServe: () => Effect.die("unexpected Tailscale Serve update"),
    setWslBackendEnabled: () => Effect.die("unexpected WSL backend toggle"),
    setWslDistro: () => Effect.die("unexpected WSL distro change"),
    setWslOnly: () => Effect.die("unexpected WSL-only toggle"),
    setCustomFrontend: () => Effect.die("unexpected custom frontend change"),
    setLocalEnvironmentEnabled: () => Effect.die("unexpected local environment toggle"),
    applyWslWindowsFallback: Effect.die("unexpected WSL Windows fallback"),
    applyWslWindowsFallbackInMemory: Effect.die("unexpected WSL Windows fallback"),
  } satisfies DesktopAppSettings.DesktopAppSettings["Service"]);

  const layerElectronWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
    create: (options) =>
      Effect.sync(() => {
        input.createdWindowOptions?.push(options);
      }).pipe(
        Effect.andThen(Ref.update(input.createCount, (count) => count + 1)),
        Effect.andThen(input.onWindowCreate ?? Effect.void),
        Effect.as(input.window),
      ),
    main: Ref.get(input.mainWindow),
    currentMainOrFirst: Ref.get(input.mainWindow).pipe(
      Effect.map(Option.orElse(() => Option.fromNullishOr(input.fallbackWindow ?? null))),
    ),
    focusedMainOrFirst:
      input.focusedWindow === undefined
        ? Ref.get(input.mainWindow)
        : Effect.sync(() =>
            Option.fromNullishOr(
              typeof input.focusedWindow === "function"
                ? input.focusedWindow()
                : input.focusedWindow,
            ),
          ),
    setMain: (window) => Ref.set(input.mainWindow, Option.some(window)),
    clearMain: () => Ref.set(input.mainWindow, Option.none()),
    prepareReveal: () => Effect.succeed(false),
    reveal: (window) => Effect.sync(() => input.onReveal?.(window)),
    sendAll: () => Effect.void,
    destroyAll: input.destroyAll ?? Effect.void,
    syncAllAppearance: (sync) =>
      input.appearanceWindows === undefined
        ? sync(input.window, { titleBarOverlay: true })
        : Effect.forEach(
            input.appearanceWindows,
            ({ window, titleBarOverlay }) => sync(window, { titleBarOverlay }),
            { discard: true },
          ),
  } satisfies ElectronWindow.ElectronWindow["Service"]);

  return DesktopWindow.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDesktopAssets,
        Layer.succeed(DesktopRendererHistory.DesktopRendererHistory, {
          register: () => Effect.void,
          recordMetrics: () => Effect.void,
          shutdown: Effect.void,
        }),
        input.platform === undefined
          ? layerDesktopEnvironment
          : layerDesktopEnvironmentFor(input.platform),
        layerDesktopAppSettings,
        layerDesktopClientSettings,
        layerDesktopServerExposure,
        DesktopState.layer,
        layerElectronApp,
        Layer.succeed(ElectronMenu.ElectronMenu, {
          setApplicationMenu: () => Effect.void,
          showContextMenu: () => Effect.succeedNone,
          popupTemplate: input.onPopupTemplate ?? (() => Effect.void),
        }),
        Layer.succeed(ElectronShell.ElectronShell, {
          openExternal: (url) =>
            Effect.sync(() => {
              input.openedExternalUrls?.push(url);
              return true;
            }),
          openSystemSettings: () => Effect.succeed(true),
          copyText: input.onCopyText ?? (() => Effect.void),
        } satisfies ElectronShell.ElectronShell["Service"]),
        layerElectronTheme(input.darkAppearance),
        layerElectronWindow,
        Layer.succeed(DesktopPrimaryPaste.DesktopPrimaryPaste, {
          enabled: input.primaryPasteEnabled ?? true,
        }),
        Layer.mock(PreviewPasskeys.PreviewPasskeys)({
          bridgeEnabled: input.previewPasskeyBridgeEnabled ?? false,
          installSessionHandlers: () => {},
          attachGuest: () => () => {},
        }),
        Layer.mock(PreviewManager.PreviewManager)({
          getBrowserSession: () => Effect.succeed({} as Electron.Session),
          setMainWindow: input.setPreviewMainWindow ?? (() => Effect.void),
          prepareWebview: () => Effect.void,
          isBrowserPartition: (partition) => partition.startsWith("persist:coop-code-preview-"),
          getBrowserPartition: () => Effect.succeed("persist:coop-code-preview-test"),
          reapplyZoom: () =>
            Effect.sync(() => {
              input.previewZoomReapplies?.push(input.window.webContents.getZoomLevel());
            }),
        }),
      ),
    ),
    Layer.merge(DesktopState.layer),
  );
}

const makeSplashScenario = (createOutcomes: readonly (Electron.BrowserWindow | null)[]) =>
  Effect.gen(function* () {
    const createdWindows = yield* Ref.make<Electron.BrowserWindow[]>([]);
    const createCalls = yield* Ref.make(0);
    const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
    const revealedWindows = yield* Ref.make<Electron.BrowserWindow[]>([]);
    const fallbackWindow = createOutcomes.find(
      (window): window is Electron.BrowserWindow => window !== null,
    );

    const currentMainOrFirst = Effect.gen(function* () {
      const registered = yield* Ref.get(mainWindow);
      if (Option.isSome(registered)) {
        return registered;
      }
      const created = yield* Ref.get(createdWindows);
      return Option.fromNullishOr(created[0] ?? null);
    });

    const electronWindowShape = {
      create: () =>
        Effect.gen(function* () {
          const index = yield* Ref.getAndUpdate(createCalls, (count) => count + 1);
          const outcome = createOutcomes[index] ?? null;
          if (outcome === null) {
            return yield* new ElectronWindow.ElectronWindowCreateError({
              options: {
                title: null,
                width: null,
                height: null,
                minWidth: null,
                minHeight: null,
                show: null,
                modal: null,
                frame: null,
                transparent: null,
                backgroundColor: null,
                webPreferences: {
                  preload: null,
                  partition: null,
                  backgroundThrottling: null,
                  sandbox: null,
                  contextIsolation: null,
                  nodeIntegration: null,
                  webviewTag: null,
                },
              },
              cause: new Error("simulated window-open failure"),
            });
          }
          yield* Ref.update(createdWindows, (windows) => [...windows, outcome]);
          return outcome;
        }),
      main: Ref.get(mainWindow),
      currentMainOrFirst,
      focusedMainOrFirst: currentMainOrFirst,
      setMain: (window) => Ref.set(mainWindow, Option.some(window)),
      clearMain: () => Ref.set(mainWindow, Option.none()),
      prepareReveal: () => Effect.succeed(false),
      reveal: (window) => Ref.update(revealedWindows, (windows) => [...windows, window]),
      sendAll: () => Effect.void,
      destroyAll: Effect.void,
      syncAllAppearance: (sync) =>
        fallbackWindow ? sync(fallbackWindow, { titleBarOverlay: true }) : Effect.void,
    } satisfies ElectronWindow.ElectronWindow["Service"];

    const layer = DesktopWindow.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerDesktopAssets,
          Layer.succeed(DesktopRendererHistory.DesktopRendererHistory, {
            register: () => Effect.void,
            recordMetrics: () => Effect.void,
            shutdown: Effect.void,
          }),
          layerDesktopEnvironment,
          DesktopAppSettings.layerTest(),
          layerDesktopClientSettings,
          layerDesktopServerExposure,
          DesktopState.layer,
          layerElectronApp,
          layerElectronMenu,
          Layer.succeed(ElectronShell.ElectronShell, {
            openExternal: () => Effect.succeed(true),
            openSystemSettings: () => Effect.succeed(true),
            copyText: () => Effect.void,
          } satisfies ElectronShell.ElectronShell["Service"]),
          layerElectronTheme(),
          Layer.succeed(ElectronWindow.ElectronWindow, electronWindowShape),
          Layer.succeed(DesktopPrimaryPaste.DesktopPrimaryPaste, { enabled: true }),
          Layer.mock(PreviewPasskeys.PreviewPasskeys)({
            bridgeEnabled: false,
            installSessionHandlers: () => {},
            attachGuest: () => () => {},
          }),
          Layer.mock(PreviewManager.PreviewManager)({
            getBrowserSession: () => Effect.succeed({} as Electron.Session),
            setMainWindow: () => Effect.void,
            isBrowserPartition: (partition) => partition.startsWith("persist:coop-code-preview-"),
            getBrowserPartition: () => Effect.succeed("persist:coop-code-preview-test"),
          }),
        ),
      ),
    );

    return { layer, createCalls, mainWindow, revealedWindows } as const;
  });

const captureOne = DesktopSnapShotId.make("11111111-1111-4111-8111-111111111111");
const captureTwo = DesktopSnapShotId.make("22222222-2222-4222-8222-222222222222");

describe("DesktopWindow", () => {
  it("restores bounds only when the window fits within a connected display", () => {
    const persistedBounds = { x: 2040, y: 80, width: 1320, height: 880 };
    const displays = [
      { x: 0, y: 0, width: 1920, height: 1080 },
      { x: 1920, y: 0, width: 2560, height: 1440 },
    ];

    assert.deepEqual(
      DesktopWindow.resolveInitialMainWindowBounds(persistedBounds, displays),
      persistedBounds,
    );
    assert.deepEqual(
      DesktopWindow.resolveInitialMainWindowBounds(persistedBounds, [displays[0]!]),
      DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE,
    );
  });

  it("restores a window saved 1px past a display edge, and nothing further out", () => {
    const displays = [
      { x: 0, y: 0, width: 1920, height: 1280 },
      { x: 1920, y: 0, width: 1280, height: 1920 },
    ];
    const snappedBounds = { x: 1921, y: 30, width: 1280, height: 945 };

    assert.strictEqual(
      DesktopWindow.resolveInitialMainWindowBounds(snappedBounds, displays),
      snappedBounds,
    );
    for (const bounds of [
      { x: 1922, y: 30, width: 1280, height: 945 },
      { x: 1918, y: 30, width: 1280, height: 945 },
      { x: 1921, y: -2, width: 1279, height: 945 },
      { x: 1920, y: 976, width: 1280, height: 946 },
    ]) {
      assert.deepEqual(
        DesktopWindow.resolveInitialMainWindowBounds(bounds, displays),
        DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE,
      );
    }
  });

  it("rejects renderer navigations whose origin only serializes as null", () => {
    for (const applicationUrl of ["coop-code://app/", "coop-code-dev://app/"]) {
      assert.isTrue(
        DesktopWindow.isSameOriginRendererNavigation({
          applicationUrl,
          navigationUrl: `${applicationUrl}threads?id=1#latest`,
        }),
        applicationUrl,
      );
    }
    for (const navigationUrl of [
      "coop-code://other/",
      "coop-code://app.example/",
      "coop-code://app:8080/",
      "coop-code://user@other/",
      "coop:app",
      "coop-code-dev://app/",
      "file:///etc/passwd",
      "data:text/html,<p>hi</p>",
      "javascript:alert(1)",
      "about:blank",
      "blob:coop-code://app/0b5e2c4a",
    ]) {
      assert.isFalse(
        DesktopWindow.isSameOriginRendererNavigation({
          applicationUrl: "coop-code://app/",
          navigationUrl,
        }),
        navigationUrl,
      );
    }
    assert.isFalse(
      DesktopWindow.isSameOriginRendererNavigation({
        applicationUrl: "data:text/html,app",
        navigationUrl: "data:text/html,other",
      }),
    );
  });

  it.effect(
    "opens and reopens the window without backend readiness when local execution is disabled",
    () =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const layer = layerTest({
          window: fakeWindow.window,
          createCount,
          mainWindow,
          createdWindowOptions: [],
          desktopSettings: {
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            localEnvironmentEnabled: false,
          },
        });
        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.createMainIfBackendReady;
          assert.equal(yield* Ref.get(createCount), 1);
          yield* Ref.set(mainWindow, Option.none());
          yield* desktopWindow.activate;
          assert.equal(yield* Ref.get(createCount), 2);
          yield* Ref.set(mainWindow, Option.none());
          yield* desktopWindow.dispatchMenuAction("new-thread");
          assert.equal(yield* Ref.get(createCount), 3);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each(["before", "after"] as const)(
    "keeps a closed startup window closed until activation %s backend readiness",
    (activation) =>
      Effect.gen(function* () {
        const fake = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        yield* Effect.gen(function* () {
          const windows = yield* DesktopWindow.DesktopWindow;
          yield* windows.ensureMain;
          fake.windowListeners.get("ready-to-show")?.();
          fake.isDestroyed.mockReturnValue(true);
          fake.windowListeners.get("closed")?.();
          assert.isTrue(Option.isNone(yield* Ref.get(mainWindow)));
          if (activation === "after") {
            yield* windows.handleBackendReady(new URL("http://127.0.0.1:3773"));
            assert.equal(yield* Ref.get(createCount), 1);
          }
          fake.isDestroyed.mockReturnValue(false);
          yield* windows.activate;
          assert.equal(yield* Ref.get(createCount), 2);
          yield* windows.handleBackendReady(new URL("http://127.0.0.1:3773"));
          assert.equal(yield* Ref.get(createCount), 2);
        }).pipe(Effect.provide(layerTest({ window: fake.window, createCount, mainWindow })));
      }),
  );

  it.effect.each(["renderer", "backend"] as const)(
    "reveals the painted boot shell when %s becomes ready first",
    (first) =>
      Effect.gen(function* () {
        const fake = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const reveal = vi.fn();
        const painted = Promise.withResolvers<void>();
        yield* Effect.gen(function* () {
          const windows = yield* DesktopWindow.DesktopWindow;
          yield* windows.ensureMain;
          assert.equal(fake.loadURL.mock.calls.length, 1);
          yield* windows.activate;
          yield* windows.revealOrCreateMain;
          yield* windows.dispatchMenuAction("open-settings");
          assert.equal(reveal.mock.calls.length, 0);
          if (first === "backend") {
            yield* windows.handleBackendReady(new URL("http://127.0.0.1:3773"));
            assert.equal(reveal.mock.calls.length, 0);
          }
          fake.windowListeners.get("ready-to-show")?.();
          yield* Effect.promise(() => painted.promise);
          assert.equal(reveal.mock.calls.length, 1);
          yield* windows.handleBackendReady(new URL("http://127.0.0.1:3773"));
          assert.equal(yield* Ref.get(createCount), 1);
          assert.equal(reveal.mock.calls.length, 1);
          yield* windows.handleBackendNotReady;
          yield* windows.activate;
          assert.equal(reveal.mock.calls.length, 2);
        }).pipe(
          Effect.provide(
            layerTest({
              window: fake.window,
              createCount,
              mainWindow,
              onReveal: () => {
                reveal();
                painted.resolve();
              },
            }),
          ),
        );
      }),
  );

  it.effect("leaves Cmd+W to the renderer and blocks repeated presses", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const beforeInput = fakeWindow.webContentsListeners.get("before-input-event");
        if (!beforeInput) {
          return yield* Effect.die("before-input-event listener was not registered");
        }

        let prevented = false;
        const event = { preventDefault: () => (prevented = true) };
        const input = {
          type: "keyDown",
          isAutoRepeat: true,
          key: "W",
          meta: true,
          control: false,
          alt: false,
          shift: false,
        };
        beforeInput(event, input);
        assert.isTrue(prevented);

        prevented = false;
        beforeInput(event, { ...input, isAutoRepeat: false });
        assert.isFalse(prevented);

        prevented = false;
        beforeInput(event, { ...input, meta: false });
        assert.isFalse(prevented);

        assert.deepEqual(
          fakeWindow.setIgnoreMenuShortcuts.mock.calls.map(([ignore]) => ignore),
          [true, true, false],
        );
        beforeInput(event, { ...input, key: "r", isAutoRepeat: false });
        assert.isFalse(fakeWindow.setIgnoreMenuShortcuts.mock.lastCall?.[0]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("ignores input that arrives after the window is destroyed", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const beforeInput = fakeWindow.webContentsListeners.get("before-input-event");
        const inputEvent = fakeWindow.webContentsListeners.get("input-event");
        if (!beforeInput || !inputEvent) {
          return yield* Effect.die("input listeners were not registered");
        }

        // Electron throws on any member access of a destroyed BrowserWindow.
        fakeWindow.isDestroyed.mockReturnValue(true);
        Object.defineProperty(fakeWindow.window, "webContents", {
          get: () => {
            throw new TypeError("Object has been destroyed");
          },
        });

        // A held Cmd+Q quits from the grace timer, so the trailing Q keyUp lands here.
        assert.doesNotThrow(() =>
          beforeInput(
            { preventDefault: () => {} },
            {
              type: "keyUp",
              isAutoRepeat: false,
              key: "q",
              meta: true,
              control: false,
              alt: false,
              shift: false,
            },
          ),
        );
        assert.doesNotThrow(() => inputEvent({}, { type: "gestureScrollEnd" }));
      }).pipe(Effect.provide(layer));
    }),
  );

  // Chromium hands the main window's zoom level down to embedded preview
  // guests, so every app zoom has to put the preview browser back at its own
  // zoom or zooming the UI drags the previewed page with it.
  it.effect("zooms main with a focused popup and reapplies preview zoom", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const popup = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const previewZoomReapplies: number[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        previewZoomReapplies,
        focusedWindow: popup.window,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        yield* desktopWindow.zoomMain("out");
        yield* desktopWindow.zoomMain("out");
        yield* desktopWindow.zoomMain("in");
        yield* desktopWindow.zoomMain("reset");

        assert.deepEqual(
          fakeWindow.setZoomLevel.mock.calls.map(([level]) => level),
          [-0.5, -1, -0.5, 0],
        );
        assert.deepEqual(previewZoomReapplies, [-0.5, -1, -0.5, 0]);
        assert.equal(popup.setZoomLevel.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("zooms the app from Ctrl+wheel like the menu does", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const previewZoomReapplies: number[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        previewZoomReapplies,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const zoomChanged = fakeWindow.webContentsListeners.get("zoom-changed");
        if (!zoomChanged) return yield* Effect.die("zoom-changed listener was not registered");
        zoomChanged({}, "in");
        zoomChanged({}, "out");
        zoomChanged({}, "out");

        assert.deepEqual(
          fakeWindow.setZoomLevel.mock.calls.map(([level]) => level),
          [0.5, 0, -0.5],
        );
        assert.deepEqual(previewZoomReapplies, [0.5, 0, -0.5]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("routes menu commands to the main window even when a popup has focus", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const popup = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        focusedWindow: popup.window,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        yield* desktopWindow.runMainContentsCommand("reload");
        yield* desktopWindow.runMainContentsCommand("forceReload");
        yield* desktopWindow.runMainContentsCommand("toggleDevTools");
        yield* desktopWindow.dispatchMenuAction("open-settings");

        assert.deepEqual(fakeWindow.send.mock.calls, [["desktop:menu-action", "open-settings"]]);
        assert.equal(popup.send.mock.calls.length, 0);
        assert.equal(fakeWindow.reload.mock.calls.length, 1);
        assert.equal(fakeWindow.reloadIgnoringCache.mock.calls.length, 1);
        assert.equal(fakeWindow.toggleDevTools.mock.calls.length, 1);
        assert.equal(popup.reload.mock.calls.length, 0);
        assert.equal(popup.reloadIgnoringCache.mock.calls.length, 0);
        assert.equal(popup.toggleDevTools.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("uses the selected Chat guest even when Electron reports stale focus", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const foreground = makeFakeBrowserWindow(2);
      const background = makeFakeBrowserWindow(3);
      const popup = makeFakeBrowserWindow(4);
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      let focusedWindow = fakeWindow.window;
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        focusedWindow: () => focusedWindow,
        platform: "win32",
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        const session = vi.mocked(Electron.session.fromPartition).mock.results.at(-1)?.value;
        for (const guest of [foreground, background]) {
          Object.assign(guest.window.webContents, { session });
          fakeWindow.webContentsListeners.get("did-attach-webview")!({}, guest.window.webContents);
          assert.deepEqual(vi.mocked(guest.window.webContents.setZoomMode).mock.calls, [
            ["isolated"],
          ]);
        }
        Object.assign(popup.window.webContents, { session });
        foreground.webContentsListeners.get("did-create-window")!(popup.window);

        const ipc = fakeWindow.webContentsListeners.get("ipc-message")!;
        const sender = { senderFrame: fakeWindow.window.webContents.mainFrame };
        const select = (active: boolean, guestId: number | null) =>
          ipc(sender, SET_CHAT_WORKSPACE_CHANNEL, active, guestId);
        using staleFocus = vi
          .spyOn(Electron.webContents, "getFocusedWebContents")
          .mockReturnValue(background.window.webContents);

        select(true, foreground.window.webContents.id);
        assert.lengthOf(foreground.focusContents.mock.calls, 1);
        const closeTab = (guest: typeof foreground, meta = false) => {
          const preventDefault = vi.fn();
          guest.webContentsListeners.get("before-input-event")!(
            { preventDefault },
            { type: "keyDown", key: "w", control: true, meta },
          );
          return preventDefault.mock.calls.length;
        };
        assert.equal(closeTab(background), 0);
        assert.equal(closeTab(foreground, true), 0);
        assert.equal(closeTab(foreground), 1);
        assert.deepEqual(fakeWindow.send.mock.lastCall, [MENU_ACTION_CHANNEL, "chat.close-tab"]);
        ipc(
          { senderFrame: { url: sender.senderFrame.url } },
          SET_CHAT_WORKSPACE_CHANNEL,
          true,
          background.window.webContents.id,
        );
        yield* desktopWindow.runMainContentsCommand("reload");
        yield* desktopWindow.runMainContentsCommand("forceReload");
        for (const direction of ["in", "out", "reset"] as const) {
          yield* desktopWindow.zoomMain(direction);
        }
        yield* desktopWindow.runMainContentsCommand("toggleDevTools");
        assert.lengthOf(foreground.reload.mock.calls, 1);
        assert.lengthOf(foreground.reloadIgnoringCache.mock.calls, 1);
        assert.deepEqual(foreground.setZoomLevel.mock.calls, [[0.5], [0], [0]]);
        assert.lengthOf(foreground.toggleDevTools.mock.calls, 0);
        assert.lengthOf(fakeWindow.toggleDevTools.mock.calls, 1);
        assert.deepEqual(
          fakeWindow.send.mock.calls.filter(([channel]) => channel === CHAT_ZOOM_CHANGED_CHANNEL),
          [
            [CHAT_ZOOM_CHANGED_CHANNEL, 2, 0.5],
            [CHAT_ZOOM_CHANGED_CHANNEL, 2, 0],
            [CHAT_ZOOM_CHANGED_CHANNEL, 2, 0],
          ],
        );
        ipc(sender, CHAT_ZOOM_CHANNEL, background.window.webContents.id, "in");
        assert.lengthOf(background.setZoomLevel.mock.calls, 0);
        ipc(sender, CHAT_ZOOM_CHANNEL, foreground.window.webContents.id, "in");
        assert.deepEqual(fakeWindow.send.mock.lastCall, [CHAT_ZOOM_CHANGED_CHANNEL, 2, 0.5]);

        focusedWindow = popup.window;
        const notifications = fakeWindow.send.mock.calls.length;
        yield* desktopWindow.runMainContentsCommand("reload");
        yield* desktopWindow.zoomMain("in");
        assert.lengthOf(popup.reload.mock.calls, 1);
        assert.deepEqual(popup.setZoomLevel.mock.calls, [[0.5]]);
        assert.lengthOf(fakeWindow.send.mock.calls, notifications);
        assert.lengthOf(fakeWindow.reload.mock.calls, 0);
        assert.lengthOf(fakeWindow.setZoomLevel.mock.calls, 0);
        select(false, null);
        yield* desktopWindow.runMainContentsCommand("forceReload");
        assert.lengthOf(popup.reloadIgnoringCache.mock.calls, 1);
        popup.windowListeners.get("closed")!();
        assert.deepEqual(
          fakeWindow.send.mock.calls.filter(
            ([channel]) => channel === "desktop:chat-popup-changed",
          ),
          [
            ["desktop:chat-popup-changed", true],
            ["desktop:chat-popup-changed", false],
          ],
        );

        focusedWindow = fakeWindow.window;
        select(true, popup.window.webContents.id);
        yield* desktopWindow.runMainContentsCommand("reload");
        yield* desktopWindow.zoomMain("out");
        assert.lengthOf(fakeWindow.reload.mock.calls, 0);
        assert.lengthOf(foreground.reload.mock.calls, 1);
        assert.lengthOf(popup.reload.mock.calls, 1);
        assert.lengthOf(fakeWindow.setZoomLevel.mock.calls, 0);

        select(true, background.window.webContents.id);
        assert.lengthOf(background.focusContents.mock.calls, 1);
        yield* desktopWindow.runMainContentsCommand("forceReload");
        assert.lengthOf(background.reloadIgnoringCache.mock.calls, 1);

        select(false, null);
        assert.lengthOf(fakeWindow.focusContents.mock.calls, 2);
        assert.equal(closeTab(background), 0);
        yield* desktopWindow.runMainContentsCommand("reload");
        yield* desktopWindow.runMainContentsCommand("forceReload");
        const setHostZoom = fakeWindow.setZoomLevel.getMockImplementation()!;
        const setForegroundZoom = foreground.setZoomLevel.getMockImplementation()!;
        const setBackgroundZoom = background.setZoomLevel.getMockImplementation()!;
        setForegroundZoom(1);
        setBackgroundZoom(-0.5);
        fakeWindow.setZoomLevel.mockImplementation((level) => {
          setHostZoom(level);
          setForegroundZoom(level);
          setBackgroundZoom(level);
        });
        yield* desktopWindow.zoomMain("reset");
        assert.lengthOf(fakeWindow.reload.mock.calls, 1);
        assert.lengthOf(fakeWindow.reloadIgnoringCache.mock.calls, 1);
        assert.deepEqual(fakeWindow.setZoomLevel.mock.calls, [[0]]);
        assert.equal(foreground.window.webContents.getZoomLevel(), 1);
        assert.equal(background.window.webContents.getZoomLevel(), -0.5);
        assert.lengthOf(background.reload.mock.calls, 0);
        assert.lengthOf(background.reloadIgnoringCache.mock.calls, 1);
        assert.lengthOf(staleFocus.mock.calls, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("keeps blank OAuth popups and AWS tab links in the Chat partition", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const tab = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const openedExternalUrls: unknown[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        openedExternalUrls,
      });
      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        const session = vi.mocked(Electron.session.fromPartition).mock.results.at(-1)?.value;
        const loadURL = vi.fn(async () => {});
        const preferences: Electron.WebPreferences = {};
        fakeWindow.webContentsListeners.get("will-attach-webview")!({}, preferences, {
          partition: "persist:coop-chat-browser",
          src: "https://profile.aws.amazon.com/",
        });
        assert.isTrue(preferences.disableHtmlFullscreenWindowResize);
        Object.assign(tab.window.webContents, {
          session,
          loadURL,
          getURL: () => "https://profile.aws.amazon.com/",
        });
        fakeWindow.webContentsListeners.get("did-attach-webview")!({}, tab.window.webContents);
        const open = vi.mocked(tab.window.webContents.setWindowOpenHandler).mock.calls[0]![0];
        const details = (url: string) => ({
          url,
          disposition: "foreground-tab" as const,
          features: "",
          frameName: "",
          referrer: { url: "", policy: "default" as const },
        });
        const blank = open(details("about:blank"));
        assert.equal(blank.action, "allow");
        if (blank.action === "allow") {
          assert.strictEqual(blank.overrideBrowserWindowOptions?.parent, fakeWindow.window);
          assert.equal(
            blank.overrideBrowserWindowOptions?.webPreferences?.partition,
            "persist:coop-chat-browser",
          );
        }
        const awsUrl = "https://us-east-1.quicksight.aws.amazon.com/";
        assert.deepEqual(open(details(awsUrl)), { action: "deny" });
        assert.deepEqual(loadURL.mock.calls, [[awsUrl]]);
        const external = "https://elsewhere.invalid/";
        assert.deepEqual(open(details(external)), { action: "deny" });
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(openedExternalUrls, [external]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("recreates main for Settings when only an unregistered popup survives", () =>
    Effect.gen(function* () {
      const main = makeFakeBrowserWindow();
      const auxiliary = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());

      yield* Effect.gen(function* () {
        const windows = yield* DesktopWindow.DesktopWindow;
        yield* windows.dispatchMenuAction("open-settings");
        assert.deepEqual(main.send.mock.calls, [["desktop:menu-action", "open-settings"]]);
        assert.equal(auxiliary.send.mock.calls.length, 0);
        assert.equal(yield* Ref.get(createCount), 1);
        assert.strictEqual(yield* windows.ensureMain, main.window);
        assert.equal(yield* Ref.get(createCount), 1);
      }).pipe(
        Effect.provide(
          layerTest({
            window: main.window,
            createCount,
            mainWindow,
            fallbackWindow: auxiliary.window,
            desktopSettings: {
              ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
              localEnvironmentEnabled: false,
            },
          }),
        ),
      );
    }),
  );

  it.effect("does not open main or splash windows once quitting has started", () =>
    Effect.gen(function* () {
      const fake = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      yield* Effect.gen(function* () {
        const windows = yield* DesktopWindow.DesktopWindow;
        const state = yield* DesktopState.DesktopState;
        yield* Ref.set(state.quitting, true);

        yield* windows.showConnectingSplash;
        yield* windows.handleBackendReady(new URL("http://127.0.0.1:3773"));
        yield* windows.activate;
        yield* windows.dispatchMenuAction("open-settings");
        for (const creation of [
          windows.createMain,
          windows.ensureMain,
          windows.revealOrCreateMain,
        ]) {
          assert.isTrue(Exit.isFailure(yield* Effect.exit(creation)));
        }

        assert.equal(yield* Ref.get(createCount), 0);
        assert.isTrue(Option.isNone(yield* Ref.get(mainWindow)));
        assert.equal(fake.send.mock.calls.length, 0);
      }).pipe(Effect.provide(layerTest({ window: fake.window, createCount, mainWindow })));
    }),
  );

  it.effect.each(["main", "splash"] as const)(
    "destroys a %s window when quit races native creation without loading or revealing it",
    (kind) =>
      Effect.gen(function* () {
        const fake = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const creationStarted = yield* Deferred.make<void>();
        const releaseCreation = yield* Deferred.make<void>();
        const reveal = vi.fn();
        const layer = layerTest({
          window: fake.window,
          createCount,
          mainWindow,
          onWindowCreate: Deferred.succeed(creationStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseCreation)),
          ),
          destroyAll: Effect.sync(() => fake.isDestroyed.mockReturnValue(true)),
          onReveal: reveal,
        });

        yield* Effect.gen(function* () {
          const windows = yield* DesktopWindow.DesktopWindow;
          const state = yield* DesktopState.DesktopState;
          const fiber = yield* (
            kind === "splash"
              ? windows.showConnectingSplash
              : windows.handleBackendReady(new URL("http://127.0.0.1:3773"))
          ).pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(creationStarted);
          yield* Ref.set(state.quitting, true);
          yield* Deferred.succeed(releaseCreation, undefined);
          assert.isTrue(Exit.isSuccess(yield* Fiber.await(fiber)));
          assert.equal(yield* Ref.get(createCount), 1);
          assert.isTrue(fake.window.isDestroyed());
          assert.isTrue(Option.isNone(yield* Ref.get(mainWindow)));
          assert.equal(fake.loadURL.mock.calls.length, 0);
          assert.equal(fake.openDevTools.mock.calls.length, 0);
          assert.equal(reveal.mock.calls.length, 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each(["backend ready", "activation", "renderer event"] as const)(
    "quietly cancels %s when quit races preview cleanup",
    (entry) =>
      Effect.gen(function* () {
        const fake = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const previewStarted = yield* Deferred.make<void>();
        const releasePreview = yield* Deferred.make<void>();
        const reveal = vi.fn();
        const warnings: unknown[] = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn" || logLevel === "Error") warnings.push(message);
        });
        const layer = layerTest({
          window: fake.window,
          createCount,
          mainWindow,
          desktopSettings: {
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            localEnvironmentEnabled: false,
          },
          setPreviewMainWindow: () =>
            Deferred.succeed(previewStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releasePreview)),
            ),
          destroyAll: Effect.sync(() => fake.isDestroyed.mockReturnValue(true)),
          onReveal: reveal,
        });

        yield* Effect.gen(function* () {
          const windows = yield* DesktopWindow.DesktopWindow;
          const state = yield* DesktopState.DesktopState;
          const creation =
            entry === "backend ready"
              ? windows.handleBackendReady(new URL("http://127.0.0.1:3773"))
              : entry === "activation"
                ? windows.activate
                : windows.dispatchMenuAction("open-settings");
          const fiber = yield* creation.pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(previewStarted);
          yield* Ref.set(state.quitting, true);
          // Cover both an already-destroyed window and one shutdown has yet to destroy.
          fake.isDestroyed.mockReturnValue(entry !== "backend ready");
          yield* Deferred.succeed(releasePreview, undefined);

          assert.isTrue(Exit.isSuccess(yield* Fiber.await(fiber)));
          assert.isTrue(fake.window.isDestroyed());
          assert.isTrue(Option.isNone(yield* Ref.get(mainWindow)));
          assert.equal(fake.loadURL.mock.calls.length, 0);
          assert.equal(fake.openDevTools.mock.calls.length, 0);
          assert.equal(fake.send.mock.calls.length, 0);
          assert.equal(reveal.mock.calls.length, 0);
          assert.deepEqual(warnings, []);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(layer, Logger.layer([logger], { mergeWithExisting: false })),
          ),
        );
      }),
  );

  it.effect("persists normal bounds and state for a maximized window", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.isMaximized.mockReturnValue(true);
      fakeWindow.getBounds.mockReturnValue({ x: 0, y: 0, width: 1920, height: 1080 });
      fakeWindow.getNormalBounds.mockReturnValue({ x: 220, y: 140, width: 1380, height: 920 });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const mainWindowMaximizedUpdates: boolean[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
        mainWindowMaximizedUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const close = fakeWindow.windowListeners.get("close");
        if (!close) {
          return yield* Effect.die("window close listener was not registered");
        }
        close();
        yield* Effect.promise(() => Promise.resolve());

        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 220, y: 140, width: 1380, height: 920 }]);
        assert.deepEqual(mainWindowMaximizedUpdates, [true]);
        assert.equal(fakeWindow.getNormalBounds.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each([
    { normal: "on display 1", width: 1920, height: 1080, x: 220 },
    { normal: "on display 1", width: 1280, height: 720, x: 220 },
    { normal: "straddling both displays", width: 1920, height: 1080, x: 1800 },
  ])(
    "persists bounds on the display a maximized window was moved to ($width x $height, normal $normal)",
    ({ width, height, x }) =>
      Effect.gen(function* () {
        const displayOne = { x: 0, y: 0, width: 1920, height: 1080 };
        const displayTwo = { x: 1920, y: 0, width, height };
        const getAllDisplays = vi.mocked(Electron.screen.getAllDisplays);
        getAllDisplays.mockReturnValue([
          { bounds: displayOne, workArea: displayOne },
          { bounds: displayTwo, workArea: displayTwo },
        ] as unknown as Electron.Display[]);
        const fakeWindow = makeFakeBrowserWindow();
        fakeWindow.isMaximized.mockReturnValue(true);
        fakeWindow.getBounds.mockReturnValue(displayTwo);
        fakeWindow.getNormalBounds.mockReturnValue({ x, y: 140, width: 1380, height: 920 });
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
        const mainWindowMaximizedUpdates: boolean[] = [];
        const layer = layerTest({
          window: fakeWindow.window,
          createCount,
          mainWindow,
          mainWindowBoundsUpdates,
          mainWindowMaximizedUpdates,
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

          const move = fakeWindow.windowListeners.get("move");
          if (!move) {
            return yield* Effect.die("window move listener was not registered");
          }
          move();
          yield* TestClock.adjust(500);
          yield* Effect.promise(() => Promise.resolve());

          const persisted = mainWindowBoundsUpdates.at(-1);
          assert.isDefined(persisted, "maximized window bounds were not persisted");
          const persistedDisplay = [displayOne, displayTwo].findIndex(
            (display) =>
              persisted.x >= display.x &&
              persisted.y >= display.y &&
              persisted.x + persisted.width <= display.x + display.width &&
              persisted.y + persisted.height <= display.y + display.height,
          );
          assert.equal(
            persistedDisplay,
            1,
            `window maximized on display 2 persisted bounds ${JSON.stringify(persisted)}, which restore on display ${persistedDisplay + 1}`,
          );
          assert.deepEqual(mainWindowMaximizedUpdates, [true]);
        }).pipe(
          Effect.provide(layer),
          Effect.ensuring(Effect.sync(() => getAllDisplays.mockReset())),
        );
      }),
  );

  it.effect.each([false, true])(
    "restores Windows bounds with the current layout marker: %s",
    (versioned) =>
      Effect.gen(function* () {
        const fake = makeFakeBrowserWindow();
        const saved = { x: 400, y: 130, width: 1111, height: 789 };
        const updates: DesktopAppSettings.DesktopWindowBounds[] = [];
        const layer = layerTest({
          window: fake.window,
          createCount: yield* Ref.make(0),
          mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
          platform: "win32",
          mainWindowBoundsUpdates: updates,
          desktopSettings: {
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            mainWindowBounds: saved,
            ...(versioned ? { mainWindowBoundsVersion: 1 as const } : {}),
          },
        });
        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
          const applied = vi.mocked(fake.window.setBounds).mock.calls.at(-1)?.[0];
          assert.isDefined(applied);
          if (versioned) assert.deepEqual(applied, saved);
          else {
            assert.strictEqual(applied.width, 1417);
            assert.strictEqual(applied.height, 1029);
            fake.windowListeners.get("close")!();
            yield* Effect.promise(() => Promise.resolve());
            assert.deepEqual(updates, [applied]);
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("preserves unrestorable bounds until the user changes the window", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
        desktopSettings: {
          ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
          mainWindowBounds: { x: 2040, y: 80, width: 1320, height: 880 },
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const close = fakeWindow.windowListeners.get("close");
        const move = fakeWindow.windowListeners.get("move");
        if (!close || !move) {
          return yield* Effect.die("window lifecycle listeners were not registered");
        }

        close();
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(mainWindowBoundsUpdates, []);

        fakeWindow.getBounds.mockReturnValue({ x: 80, y: 60, width: 1280, height: 840 });
        move();
        yield* TestClock.adjust(500);
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 80, y: 60, width: 1280, height: 840 }]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("flushes normal bounds when minimized before the debounce completes", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.getBounds.mockReturnValue({ x: 180, y: 120, width: 1440, height: 960 });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const resize = fakeWindow.windowListeners.get("resize");
        if (!resize) {
          return yield* Effect.die("window resize listener was not registered");
        }
        resize();
        yield* TestClock.adjust(250);
        // Windows reports a minimized window at -32000.
        fakeWindow.isMinimized.mockReturnValue(true);
        fakeWindow.getBounds.mockReturnValue({ x: -32_000, y: -32_000, width: 160, height: 28 });

        yield* desktopWindow.flushMainWindowBounds;
        resize();
        yield* TestClock.adjust(500);
        yield* Effect.promise(() => Promise.resolve());

        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 180, y: 120, width: 1440, height: 960 }]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "brings the window back after the renderer dies more often than the reload budget",
    () =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const layer = layerTest({ window: fakeWindow.window, createCount, mainWindow });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

          const renderProcessGone = fakeWindow.webContentsListeners.get("render-process-gone");
          if (!renderProcessGone) {
            return yield* Effect.die("render-process-gone listener was not registered");
          }
          for (let crash = 1; crash <= 4; crash++) {
            const loadsBefore = fakeWindow.loadURL.mock.calls.length;
            renderProcessGone({}, { reason: "oom", exitCode: -536870904 });
            yield* TestClock.adjust(crash < 4 ? 1_000 : 60_000);
            yield* Effect.promise(() => Promise.resolve());
            assert.isAbove(
              fakeWindow.loadURL.mock.calls.length,
              loadsBefore,
              `window shows nothing after renderer crash ${crash}`,
            );
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([
    { dark: false, background: "#F4F4F4", overlay: "#F4F4F4", symbol: "#18181b" },
    { dark: true, background: "#121213", overlay: "#121213", symbol: "#f1f1f3" },
  ])(
    "keeps Windows controls on the rendered appearance when the native theme repaints (dark=$dark)",
    (appearance) =>
      Effect.gen(function* () {
        const framed = makeFakeBrowserWindow();
        vi.mocked(framed.window.setTitleBarOverlay).mockImplementation(() => {
          throw new TypeError("Titlebar overlay is not enabled");
        });
        const overlay = makeFakeBrowserWindow();
        const layer = layerTest({
          window: overlay.window,
          createCount: yield* Ref.make(0),
          mainWindow: yield* Ref.make(Option.some(overlay.window)),
          platform: "win32",
          darkAppearance: appearance.dark,
          appearanceWindows: [
            { window: framed.window, titleBarOverlay: false },
            { window: overlay.window, titleBarOverlay: true },
          ],
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.syncAppearance;
          yield* desktopWindow.setWindowControlsAppearance(appearance.dark ? "light" : "dark");
          yield* desktopWindow.syncAppearance;
          yield* desktopWindow.setWindowControlsAppearance({ backgroundColor: "#f4f4f4" });
          yield* desktopWindow.setWindowControlsAppearance({ backgroundColor: "#f4f4f4" });
          yield* desktopWindow.setWindowControlsAppearance({ backgroundColor: "#121213" });
          yield* desktopWindow.syncAppearance;
        }).pipe(Effect.provide(layer));

        assert.deepEqual(vi.mocked(framed.window.setBackgroundColor).mock.calls, [
          [appearance.background],
          [appearance.background],
          [appearance.background],
        ]);
        assert.lengthOf(vi.mocked(framed.window.setTitleBarOverlay).mock.calls, 0);
        assert.deepEqual(vi.mocked(overlay.window.setBackgroundColor).mock.calls, [
          [appearance.background],
          [appearance.dark ? "#F4F4F4" : "#121213"],
          [appearance.dark ? "#F4F4F4" : "#121213"],
          ["#f4f4f4"],
          ["#121213"],
          ["#121213"],
        ]);
        const renderedOverlay = {
          color: appearance.dark ? "#F4F4F4" : "#121213",
          height: 38,
          symbolColor: appearance.dark ? "#18181b" : "#f1f1f3",
        };
        assert.deepEqual(vi.mocked(overlay.window.setTitleBarOverlay).mock.calls, [
          [
            {
              color: appearance.overlay,
              height: 38,
              symbolColor: appearance.symbol,
            },
          ],
          [renderedOverlay],
          [renderedOverlay],
          [{ color: "#f4f4f4", height: 38, symbolColor: "#18181b" }],
          [{ color: "#121213", height: 38, symbolColor: "#f1f1f3" }],
          [{ color: "#121213", height: 38, symbolColor: "#f1f1f3" }],
        ]);
      }),
  );

  it.effect.each([
    { window: "normal", write: "flush" },
    { window: "normal", write: "debounce" },
    { window: "maximized", write: "flush" },
    { window: "maximized", write: "debounce" },
  ] as const)("persists a $window window change minimized before its $write", (input) =>
    Effect.gen(function* () {
      const displayOne = { x: 0, y: 0, width: 1920, height: 1080 };
      const displayTwo = { x: 1920, y: 0, width: 1920, height: 1080 };
      const getAllDisplays = vi.mocked(Electron.screen.getAllDisplays);
      getAllDisplays.mockReturnValue([
        { bounds: displayOne, workArea: displayOne },
        { bounds: displayTwo, workArea: displayTwo },
      ] as unknown as Electron.Display[]);
      const maximized = input.window === "maximized";
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.isMaximized.mockReturnValue(maximized);
      fakeWindow.getBounds.mockReturnValue(
        maximized ? displayTwo : { x: 220, y: 140, width: 1380, height: 920 },
      );
      fakeWindow.getNormalBounds.mockReturnValue({ x: 220, y: 140, width: 1380, height: 920 });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const mainWindowMaximizedUpdates: boolean[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
        mainWindowMaximizedUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const move = fakeWindow.windowListeners.get("move");
        if (!move) {
          return yield* Effect.die("window move listener was not registered");
        }
        move();
        yield* TestClock.adjust(250);
        // Minimized windows report stale state: macOS unmaximized at the pre-move frame.
        fakeWindow.isMinimized.mockReturnValue(true);
        fakeWindow.isMaximized.mockReturnValue(false);
        fakeWindow.getBounds.mockReturnValue({ x: 100, y: 100, width: 1100, height: 780 });
        fakeWindow.getNormalBounds.mockReturnValue({ x: 100, y: 100, width: 1100, height: 780 });
        if (input.write === "debounce") {
          yield* TestClock.adjust(250);
          yield* Effect.promise(() => Promise.resolve());
        }
        yield* desktopWindow.flushMainWindowBounds;

        assert.deepEqual(mainWindowBoundsUpdates, [
          maximized
            ? { x: 2140, y: 140, width: 1380, height: 920 }
            : { x: 220, y: 140, width: 1380, height: 920 },
        ]);
        assert.deepEqual(mainWindowMaximizedUpdates, [maximized]);
      }).pipe(
        Effect.provide(layer),
        Effect.ensuring(Effect.sync(() => getAllDisplays.mockReset())),
      );
    }),
  );

  it.effect("maps macOS horizontal swipes to available history navigation", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({ window: fakeWindow.window, createCount, mainWindow });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        const swipe = fakeWindow.windowListeners.get("swipe");
        assert.isDefined(swipe);
        if (!swipe) return;
        const history = fakeWindow.navigationHistory;

        yield* Effect.promise(async () => {
          await swipe({}, "left");
        });
        assert.equal(history.goBack.mock.calls.length, 1);
        assert.equal(history.goForward.mock.calls.length, 0);
        yield* Effect.promise(async () => {
          await swipe({}, "right");
        });
        assert.equal(history.goForward.mock.calls.length, 1);

        yield* Effect.promise(async () => {
          await swipe({}, "up");
        });
        yield* Effect.promise(async () => {
          await swipe({}, "down");
        });
        history.canGoBack.mockReturnValue(false);
        history.canGoForward.mockReturnValue(false);
        yield* Effect.promise(async () => {
          await swipe({}, "left");
        });
        yield* Effect.promise(async () => {
          await swipe({}, "right");
        });
        assert.equal(history.goBack.mock.calls.length, 1);
        assert.equal(history.goForward.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("persists the current main window bounds before the window closes", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.getBounds.mockReturnValue({ x: 240, y: 160, width: 1410, height: 930 });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const writeStarted = yield* Deferred.make<void>();
      const allowWrite = yield* Deferred.make<void>();
      const flushCompleted = yield* Deferred.make<void>();
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
        beforeMainWindowBoundsUpdate: () =>
          Deferred.succeed(writeStarted, undefined).pipe(
            Effect.andThen(Deferred.await(allowWrite)),
            Effect.asVoid,
          ),
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const close = fakeWindow.windowListeners.get("close");
        if (!close) {
          return yield* Effect.die("window close listener was not registered");
        }
        close();
        yield* Deferred.await(writeStarted);
        fakeWindow.isDestroyed.mockReturnValue(true);

        const flushFiber = yield* desktopWindow.flushMainWindowBounds.pipe(
          Effect.andThen(Deferred.succeed(flushCompleted, undefined)),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Effect.yieldNow;
        assert.isFalse(yield* Deferred.isDone(flushCompleted));

        yield* Deferred.succeed(allowWrite, undefined);
        yield* Fiber.join(flushFiber);
        assert.isTrue(yield* Deferred.isDone(flushCompleted));

        assert.deepEqual(mainWindowBoundsUpdates, [
          {
            x: 240,
            y: 160,
            width: 1410,
            height: 930,
          },
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each([
    {
      primaryPasteEnabled: false,
      expected: [PASSKEY_BRIDGE_ARGUMENT, PRIMARY_PASTE_DISABLED_ARGUMENT],
    },
    { primaryPasteEnabled: true, expected: [PASSKEY_BRIDGE_ARGUMENT] },
  ])(
    "passes the primary-paste setting to preview guests (enabled: $primaryPasteEnabled)",
    ({ primaryPasteEnabled, expected }) =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const layer = layerTest({
          window: fakeWindow.window,
          createCount: yield* Ref.make(0),
          mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
          primaryPasteEnabled,
          previewPasskeyBridgeEnabled: true,
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

          const willAttachWebview = fakeWindow.webContentsListeners.get("will-attach-webview");
          if (!willAttachWebview) {
            return yield* Effect.die("will-attach-webview listener was not registered");
          }
          const webPreferences: Electron.WebPreferences = {
            preload: "/attacker/evil-preload.cjs",
            sandbox: false,
            contextIsolation: false,
            nodeIntegration: true,
            nodeIntegrationInSubFrames: true,
            webSecurity: false,
            allowRunningInsecureContent: true,
            webviewTag: true,
          };
          let prevented = false;
          willAttachWebview({ preventDefault: () => (prevented = true) }, webPreferences, {
            partition: "persist:coop-code-preview-test",
            src: "https://example.com/",
          });

          assert.isFalse(prevented);
          assert.isTrue(webPreferences.sandbox);
          assert.isTrue(webPreferences.contextIsolation);
          assert.isFalse(webPreferences.nodeIntegration);
          assert.isFalse(webPreferences.nodeIntegrationInSubFrames);
          assert.isTrue(webPreferences.webSecurity);
          assert.isFalse(webPreferences.allowRunningInsecureContent);
          assert.isFalse(webPreferences.webviewTag);
          assert.isTrue(webPreferences.preload?.endsWith("preview-pick-preload.cjs"));
          assert.deepEqual(webPreferences.additionalArguments, expected);

          let blockedFileSrc = false;
          willAttachWebview(
            { preventDefault: () => (blockedFileSrc = true) },
            {},
            {
              partition: "persist:coop-code-preview-test",
              src: "file:///etc/passwd",
            },
          );
          assert.isTrue(blockedFileSrc);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("opens safe off-origin renderer navigations in the system browser", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const openedExternalUrls: unknown[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        openedExternalUrls,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        for (const eventName of ["will-navigate", "will-redirect"] as const) {
          const listener = fakeWindow.webContentsListeners.get(eventName);
          if (!listener) {
            return yield* Effect.die(`${eventName} listener was not registered`);
          }
          for (const [url, expectedPrevented] of [
            ["coop-code-dev://app/threads?id=1#latest", false],
            ["coop-code-dev://other/", true],
            ["coop-code://app/", true],
          ] as const) {
            const preventDefault = vi.fn();
            listener({ preventDefault }, url);
            assert.equal(
              preventDefault.mock.calls.length,
              expectedPrevented ? 1 : 0,
              `${eventName} ${url}`,
            );
          }
        }
        assert.deepEqual(openedExternalUrls, []);

        for (const eventName of ["will-navigate", "will-redirect"] as const) {
          const listener = fakeWindow.webContentsListeners.get(eventName)!;
          let prevented = false;
          listener(
            {
              preventDefault: () => {
                prevented = true;
              },
            },
            "https://accounts.microsoft.com/oauth",
          );
          yield* Effect.promise(() => Promise.resolve());
          assert.isTrue(prevented, eventName);
        }
        assert.deepEqual(openedExternalUrls, [
          "https://accounts.microsoft.com/oauth",
          "https://accounts.microsoft.com/oauth",
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("offers to copy the bare address when right-clicking a mailto link", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const popup = yield* Deferred.make<ElectronMenu.ElectronMenuTemplateInput>();
      const copied = yield* Deferred.make<string>();
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        onPopupTemplate: (input) => Deferred.succeed(popup, input),
        onCopyText: (text) => Deferred.succeed(copied, text),
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const contextMenu = fakeWindow.webContentsListeners.get("context-menu");
        if (!contextMenu) {
          return yield* Effect.die("context-menu listener was not registered");
        }
        contextMenu(
          { preventDefault: vi.fn() },
          {
            linkURL: "mailto:restaurant%40example.com?subject=Hi",
            misspelledWord: "",
            dictionarySuggestions: [],
            mediaType: "none",
            editFlags: { canCut: false, canCopy: false, canPaste: false, canSelectAll: true },
          },
        );

        const { template } = yield* Deferred.await(popup);
        const copyEmail = template.find((item) => item.label === "Copy Email Address");
        assert.isDefined(
          copyEmail,
          `no "Copy Email Address" item in ${JSON.stringify(template.map((item) => item.label ?? item.role ?? item.type))}`,
        );
        copyEmail?.click?.(
          {} as Electron.MenuItem,
          fakeWindow.window,
          {} as Electron.KeyboardEvent,
        );
        assert.equal(yield* Deferred.await(copied), "restaurant@example.com");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "retries opening the real main on activate when a failed post-readiness open left only the splash",
    () =>
      Effect.gen(function* () {
        const splash = makeFakeBrowserWindow();
        const main = makeFakeBrowserWindow();
        const scenario = yield* makeSplashScenario([splash.window, null, main.window]);

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;

          yield* desktopWindow.showConnectingSplash;
          assert.equal(yield* Ref.get(scenario.createCalls), 1);

          const readyExit = yield* Effect.exit(
            desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773")),
          );
          assert.equal(readyExit._tag, "Failure");
          assert.equal(yield* Ref.get(scenario.createCalls), 2);
          assert.isTrue(Option.isNone(yield* Ref.get(scenario.mainWindow)));

          yield* desktopWindow.activate;
          assert.equal(yield* Ref.get(scenario.createCalls), 3);
          const registeredMain = yield* Ref.get(scenario.mainWindow);
          assert.isTrue(Option.isSome(registeredMain));
          assert.equal(Option.getOrThrow(registeredMain), main.window);
        }).pipe(Effect.provide(scenario.layer));
      }),
  );

  it.effect("delivers capture completion and late errors without taking focus back", () =>
    Effect.gen(function* () {
      const operations: Array<string> = [];
      let foreground = "Discord";
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.send.mockImplementation(() => {
        operations.push("send");
      });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        onReveal: () => {
          foreground = "Co-op Code";
          operations.push("reveal");
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        fakeWindow.windowListeners.get("ready-to-show")?.();
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        operations.length = 0;
        foreground = "Discord";
        yield* desktopWindow.dispatchSnapShotEvent({ type: "started", id: captureOne });
        assert.equal(foreground, "Co-op Code");
        foreground = "Explorer";
        yield* desktopWindow.dispatchSnapShotEvent({ type: "ready", id: captureOne });
        yield* desktopWindow.dispatchSnapShotEvent({ type: "failed", id: captureTwo });

        assert.equal(foreground, "Explorer");
        assert.deepEqual(operations, ["send", "reveal", "send", "send"]);
        assert.deepEqual(fakeWindow.send.mock.calls, [
          [SNAP_SHOT_EVENT_CHANNEL, { type: "started", id: captureOne }],
          [SNAP_SHOT_EVENT_CHANNEL, { type: "ready", id: captureOne }],
          [SNAP_SHOT_EVENT_CHANNEL, { type: "failed", id: captureTwo }],
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does not reopen a closed main window for a completed capture", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const onReveal = vi.fn();
      const layer = layerTest({ window: fakeWindow.window, createCount, mainWindow, onReveal });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        fakeWindow.isDestroyed.mockReturnValue(true);
        yield* Ref.set(mainWindow, Option.none());
        yield* desktopWindow.dispatchSnapShotEvent({ type: "ready", id: captureOne });

        assert.equal(yield* Ref.get(createCount), 1);
        assert.equal(fakeWindow.send.mock.calls.length, 0);
        assert.equal(onReveal.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("manages threadPopouts zoom, throttling hold, and cleanup on main navigation", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const popoutOne = makeFakeBrowserWindow(10);
      const popoutTwo = makeFakeBrowserWindow(11);
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const revealed: Array<Electron.BrowserWindow> = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        onReveal: (win) => {
          revealed.push(win);
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.ensureMain;
        yield* desktopWindow.zoomMain("in");
        fakeWindow.setBackgroundThrottling.mockClear();

        // Only explicitly allowed about:blank pop-outs are permitted.
        const openHandler = fakeWindow.setWindowOpenHandler.mock.calls[0]?.[0] as (
          details: Electron.HandlerDetails,
        ) => Electron.WindowOpenHandlerResponse;
        assert.equal(
          openHandler({ url: "about:blank", frameName: "thread:1" } as Electron.HandlerDetails)
            .action,
          "deny",
        );
        yield* desktopWindow.allowThreadPopout!("thread:1");
        assert.equal(
          openHandler({ url: "about:blank", frameName: "thread:1" } as Electron.HandlerDetails)
            .action,
          "allow",
        );
        // One-shot allowance is consumed on open.
        assert.equal(
          openHandler({ url: "about:blank", frameName: "thread:1" } as Electron.HandlerDetails)
            .action,
          "deny",
        );

        const onDidCreate = fakeWindow.webContentsListeners.get("did-create-window");
        assert.isDefined(onDidCreate);
        onDidCreate!(popoutOne.window, { frameName: "thread:1" });
        onDidCreate!(popoutTwo.window, { frameName: "thread:2" });

        assert.deepEqual(fakeWindow.setBackgroundThrottling.mock.calls, [[false], [false]]);
        assert.equal(popoutOne.window.webContents.getZoomLevel(), 0.5);
        assert.equal(popoutTwo.window.webContents.getZoomLevel(), 0.5);

        // Main window zoom propagates to all open pop-outs.
        yield* desktopWindow.zoomMain("in");
        assert.equal(popoutOne.window.webContents.getZoomLevel(), 1);
        assert.equal(popoutTwo.window.webContents.getZoomLevel(), 1);

        // Reveal focuses the requested pop-out window.
        yield* desktopWindow.revealThreadPopout!("thread:1");
        assert.deepEqual(revealed, [popoutOne.window]);

        // Closing one pop-out keeps background throttling disabled while another remains open.
        popoutOne.windowListeners.get("closed")?.();
        assert.deepEqual(fakeWindow.setBackgroundThrottling.mock.calls, [[false], [false]]);

        // Main navigation destroys remaining pop-outs and releases the throttling hold.
        fakeWindow.webContentsListeners.get("did-navigate")?.();
        assert.equal(popoutTwo.destroy.mock.calls.length, 1);
        assert.deepEqual(fakeWindow.setBackgroundThrottling.mock.calls, [[false], [false], [true]]);
      }).pipe(Effect.provide(layer));
    }),
  );
});
