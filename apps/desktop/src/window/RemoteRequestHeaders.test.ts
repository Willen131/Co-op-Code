import { assert, describe, it } from "@effect/vitest";

import {
  stripDesktopOriginHeaders,
  type MainWindowRequestHeaderPolicy,
} from "./RemoteRequestHeaders.ts";

const packagedPolicy: MainWindowRequestHeaderPolicy = {
  desktopOrigin: "coop-code://app",
  mainWebContentsId: 42,
  isDevelopment: false,
};

const developmentPolicy: MainWindowRequestHeaderPolicy = {
  desktopOrigin: "coop-code-dev://app",
  mainWebContentsId: 42,
  devServerOrigin: "http://192.168.1.20:5173",
  isDevelopment: true,
};

describe("RemoteRequestHeaders", () => {
  it("strips Origin and Sec-Fetch-* on outbound main-window requests", () => {
    const headers = stripDesktopOriginHeaders(packagedPolicy, {
      url: "https://remote.example.com/.well-known/coop-code/environment",
      webContentsId: 42,
      frame: { parent: null },
      requestHeaders: {
        Origin: "coop-code://app",
        "Sec-Fetch-Site": "cross-site",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Dest": "empty",
        "sec-fetch-user": "?1",
        Authorization: "Bearer secret",
        DPoP: "proof-jwt",
      },
    });

    assert.deepEqual(headers, {
      Authorization: "Bearer secret",
      DPoP: "proof-jwt",
    });
  });

  it("strips lowercase origin headers and allows null frames (WebSocket upgrades and workers)", () => {
    const headers = stripDesktopOriginHeaders(packagedPolicy, {
      url: "wss://remote.example.com/ws",
      webContentsId: 42,
      frame: null,
      requestHeaders: {
        origin: "coop-code://app",
        "Sec-Fetch-Site": "cross-site",
        Upgrade: "websocket",
      },
    });

    assert.deepEqual(headers, {
      Upgrade: "websocket",
    });
  });

  it("preserves headers for loopback in packaged builds and devServerOrigin in development", () => {
    for (const url of [
      "http://127.0.0.1:3773/api/auth/session",
      "http://localhost:3773/.well-known/coop/environment",
      "ws://127.0.0.1:3773/ws",
      "http://[::1]:3773/api/ping",
    ]) {
      const headers = stripDesktopOriginHeaders(packagedPolicy, {
        url,
        webContentsId: 42,
        frame: { parent: null },
        requestHeaders: {
          Origin: "coop-code://app",
          "Sec-Fetch-Site": "cross-site",
        },
      });
      assert.isUndefined(headers);
    }

    for (const url of [
      "http://127.0.0.1:3773/api/ping",
      "ws://localhost:5173/ws",
      "http://192.168.1.20:5173/@vite/client",
    ]) {
      const headers = stripDesktopOriginHeaders(developmentPolicy, {
        url,
        webContentsId: 42,
        frame: { parent: null },
        requestHeaders: {
          Origin: "coop-code-dev://app",
          "Sec-Fetch-Site": "cross-site",
        },
      });
      assert.isUndefined(headers);
    }
  });

  it("never touches sandboxed iframes (Origin: null), subframes, or other webContents", () => {
    for (const details of [
      {
        url: "https://remote.example.com/api/test",
        webContentsId: 42,
        frame: { parent: null },
        requestHeaders: { Origin: "null", "Sec-Fetch-Site": "cross-site" },
      },
      {
        url: "https://remote.example.com/api/test",
        webContentsId: 42,
        frame: { parent: {} },
        requestHeaders: { Origin: "coop-code://app", "Sec-Fetch-Site": "cross-site" },
      },
      {
        url: "https://remote.example.com/api/test",
        webContentsId: 99,
        frame: { parent: null },
        requestHeaders: { Origin: "coop-code://app", "Sec-Fetch-Site": "cross-site" },
      },
      {
        url: "https://remote.example.com/api/test",
        webContentsId: undefined,
        frame: null,
        requestHeaders: { Origin: "coop-code://app", "Sec-Fetch-Site": "cross-site" },
      },
      {
        url: "https://remote.example.com/api/test",
        webContentsId: 42,
        frame: { parent: null },
        requestHeaders: { "Sec-Fetch-Site": "cross-site" },
      },
    ]) {
      assert.isUndefined(stripDesktopOriginHeaders(packagedPolicy, details));
    }
  });
});
