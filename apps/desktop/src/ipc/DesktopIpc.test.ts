import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "./DesktopIpc.ts";

it.effect("answers only the main window's top frame on a trusted desktop origin", () =>
  Effect.gen(function* () {
    const mainFrame = { url: "coop-code://app/threads" };
    const invoke = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    const sync = new Map<string, DesktopIpc.DesktopIpcSyncListener>();
    const ipc = yield* DesktopIpc.DesktopIpc.pipe(
      Effect.provide(
        DesktopIpc.layer({
          removeHandler: (channel) => void invoke.delete(channel),
          handle: (channel, listener) => void invoke.set(channel, listener),
          removeAllListeners: (channel) => void sync.delete(channel),
          on: (channel, listener) => void sync.set(channel, listener),
        }).pipe(
          Layer.provide(
            Layer.mock(ElectronWindow.ElectronWindow, {
              main: Effect.succeedSome({
                webContents: { id: 1, mainFrame },
              } as unknown as Electron.BrowserWindow),
            }),
          ),
        ),
      ),
    );
    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: "token",
        payload: Schema.Void,
        result: Schema.String,
        handler: () => Effect.succeed("secret"),
      }),
    );
    yield* ipc.handleSync({ channel: "token-sync", handler: () => Effect.succeed("secret") });

    const callBoth = (sender: DesktopIpc.DesktopIpcInvokeEvent) =>
      Effect.gen(function* () {
        const event = { ...sender, returnValue: "unset" as unknown };
        sync.get("token-sync")!(event);
        return [
          yield* Effect.promise(() =>
            Promise.resolve(invoke.get("token")!(sender, undefined)).catch(() => "rejected"),
          ),
          event.returnValue,
        ] as const;
      });

    assert.deepEqual(yield* callBoth({ sender: { id: 1 }, senderFrame: mainFrame }), [
      "secret",
      "secret",
    ]);
    mainFrame.url = "coop-code-dev://app/threads?id=1";
    assert.deepEqual(yield* callBoth({ sender: { id: 1 }, senderFrame: mainFrame }), [
      "secret",
      "secret",
    ]);

    for (const untrustedUrl of [
      "https://evil.example/",
      "coop-code://other/",
      "file:///etc/passwd",
      "",
    ]) {
      mainFrame.url = untrustedUrl;
      assert.deepEqual(
        yield* callBoth({ sender: { id: 1 }, senderFrame: mainFrame }),
        ["rejected", undefined],
        untrustedUrl,
      );
    }

    mainFrame.url = "coop-code://app/threads";
    assert.deepEqual(
      yield* callBoth({ sender: { id: 1 }, senderFrame: { url: "coop-code://app/threads" } }),
      ["rejected", undefined],
    );
    assert.deepEqual(yield* callBoth({ sender: { id: 2 }, senderFrame: mainFrame }), [
      "rejected",
      undefined,
    ]);
  }),
);
