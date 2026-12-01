import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { parseWindowsChatProxyAddress, probeChatBrowserConnection } from "./ChatBrowserProxy.ts";

describe("detecting the saved Windows Chat proxy", () => {
  it.each([
    ["127.0.0.1:8765", "127.0.0.1:8765"],
    ["http=localhost:8000;https=127.0.0.1:8001", "127.0.0.1:8001"],
    ["http=localhost:8000", "localhost:8000"],
    ["http://[::1]:8765", "[::1]:8765"],
    ["socks=127.0.0.1:9000", null],
    ["http=localhost:8000;https=proxy.example:8001", null],
    ["user:password@127.0.0.1:8765", null],
    ["127.0.0.1:65536", null],
  ])("uses only a configured local HTTP endpoint from %j", (value, expected) => {
    expect(parseWindowsChatProxyAddress(`    ProxyServer    REG_SZ    ${value}\r\n`)).toBe(
      expected,
    );
  });

  it("handles an absent registry value", () => {
    expect(parseWindowsChatProxyAddress("ERROR: value not found")).toBeNull();
  });
});

const urls = ["https://first.example/", "https://second.example/path"] as const;

describe("testing Chat browser connections", () => {
  it.effect("probes both sites without credentials and reports their routes independently", () =>
    Effect.gen(function* () {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
        const status = String(input) === urls[0] ? 200 : 403;
        return new Response(null, { status });
      });
      const resolveProxy = vi.fn(async (url: string) =>
        url === urls[0] ? "DIRECT" : "PROXY localhost:8765; DIRECT",
      );
      const results = yield* probeChatBrowserConnection(
        { fetch, resolveProxy },
        [...urls, urls[0]],
        false,
      );

      expect(results).toEqual([
        { url: urls[0], route: "direct", outcome: "reachable", httpStatus: 200 },
        { url: urls[1], route: "system", outcome: "reachable", httpStatus: 403 },
      ]);
      expect(fetch).toHaveBeenCalledTimes(2);
      for (const [, options] of fetch.mock.calls) {
        expect(options).toMatchObject({
          method: "HEAD",
          credentials: "omit",
          redirect: "manual",
        });
      }
    }),
  );

  it.effect("distinguishes missing paths from missing DNS names", () =>
    Effect.gen(function* () {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
        if (String(input) === urls[0]) return new Response(null, { status: 404 });
        throw new TypeError("net::ERR_NAME_NOT_RESOLVED");
      });
      const resolveProxy = vi.fn(async () => "DIRECT");
      const results = yield* probeChatBrowserConnection({ fetch, resolveProxy }, urls, false);
      expect(results.map((result) => result.outcome)).toEqual(["notFound", "domainNotFound"]);
    }),
  );

  it.effect("keeps the manual route visible when the proxy or site cannot respond", () =>
    Effect.gen(function* () {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
        if (String(input) === urls[0]) {
          return new Response(null, { status: 407 });
        }
        throw new TypeError("Connection failed");
      });
      const resolveProxy = vi.fn(async () => "PROXY localhost:8765");
      const results = yield* probeChatBrowserConnection({ fetch, resolveProxy }, urls, true);

      expect(results).toEqual([
        { url: urls[0], route: "manual", outcome: "proxyAuthRequired", httpStatus: 407 },
        { url: urls[1], route: "manual", outcome: "unreachable", httpStatus: null },
      ]);
    }),
  );
});
