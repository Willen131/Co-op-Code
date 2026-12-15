import * as Effect from "effect/Effect";
import { beforeEach, expect, vi } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as HostProcess from "@coop-code/shared/HostProcess";

const native = vi.hoisted(() => ({
  setBadgeCount: vi.fn(),
  setOverlayIcon: vi.fn(),
  isDestroyed: vi.fn(() => false),
  getFocusedWindow: vi.fn(() => null as object | null),
  image: { isEmpty: vi.fn(() => false) },
  createFromDataURL: vi.fn(),
  webContents: { send: vi.fn() },
  listeners: new Map<string, () => void>(),
}));
vi.mock("electron", () => ({
  app: {
    setBadgeCount: native.setBadgeCount,
    on: (event: string, listener: () => void) => native.listeners.set(event, listener),
    removeListener: (event: string) => native.listeners.delete(event),
  },
  BrowserWindow: {
    getFocusedWindow: native.getFocusedWindow,
    getAllWindows: () => [native],
  },
  nativeImage: { createFromDataURL: native.createFromDataURL },
}));

import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { installNotificationBadge } from "./notificationBadge.ts";

const badge = { count: 2, image: "data:image/png;base64,aGVsbG8=" };

beforeEach(() => {
  vi.clearAllMocks();
  native.getFocusedWindow.mockReturnValue(native);
  native.isDestroyed.mockReturnValue(false);
  native.image.isEmpty.mockReturnValue(false);
  native.createFromDataURL.mockReturnValue(native.image);
  native.setBadgeCount.mockImplementation(() => true);
  native.listeners.clear();
});

it.effect.each(["linux", "darwin", "win32"] as const)(
  "%s preserves renderer badges on focus and clears on quit and disposal",
  (platform) =>
    Effect.gen(function* () {
      const expectCleared = () => {
        if (platform === "win32") {
          expect(native.setOverlayIcon).toHaveBeenLastCalledWith(null, "");
        } else {
          expect(native.setBadgeCount).toHaveBeenLastCalledWith(0);
        }
      };
      const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* installNotificationBadge();
          const handler = handlers.get("desktop:set-notification-badge")!;
          const event = { sender: { id: 1 } };
          for (const invalid of [
            { ...badge, count: -1 },
            { ...badge, count: 0.5 },
            { ...badge, count: Infinity },
            { ...badge, image: "https://example.com/icon.png" },
            { ...badge, image: `data:image/png;base64,${"a".repeat(16_384)}` },
          ]) {
            yield* Effect.promise(() => expect(handler(event, invalid)).rejects.toBeDefined());
          }
          const update = platform === "win32" ? native.setOverlayIcon : native.setBadgeCount;
          expect(update).not.toHaveBeenCalled();
          yield* Effect.promise(() => Promise.resolve(handler(event, badge)));
          native.listeners.get("browser-window-focus")?.();
          expect(update).toHaveBeenCalledTimes(1);
          if (platform === "win32") {
            expect(native.setOverlayIcon).toHaveBeenLastCalledWith(
              native.image,
              "2 threads with new notifications",
            );
          } else {
            expect(native.setBadgeCount).toHaveBeenLastCalledWith(2);
            yield* Effect.promise(() => Promise.resolve(handler(event, { count: 1, image: null })));
            expect(native.setBadgeCount).toHaveBeenLastCalledWith(1);
          }
          yield* Effect.promise(() => Promise.resolve(handler(event, { count: 0, image: null })));
          expectCleared();
          yield* Effect.promise(() => Promise.resolve(handler(event, badge)));
          native.listeners.get("before-quit")!();
          expectCleared();
          yield* Effect.promise(() => Promise.resolve(handler(event, badge)));
        }),
      ).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provide([
          ElectronApp.layer,
          DesktopIpc.layerTest({
            handle: (channel, handler) => {
              handlers.set(channel, handler);
            },
            removeHandler: (channel) => {
              handlers.delete(channel);
            },
            on: vi.fn(),
            removeAllListeners: vi.fn(),
          }),
        ]),
      );
      expectCleared();
      expect(native.webContents.send).not.toHaveBeenCalled();
      expect(native.listeners.size).toBe(0);
      expect(handlers.size).toBe(0);
    }),
);
