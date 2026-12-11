import { describe, expect, it } from "vite-plus/test";
import * as Option from "effect/Option";
import { HttpServerRequest } from "effect/http";

import { requestUrl } from "./requestUrl.ts";

const makeRequest = (
  url: string,
  headers: Readonly<Record<string, string>>,
  remoteAddress: Option.Option<string>,
) => HttpServerRequest.fromWeb(new Request(url, { headers })).modify({ remoteAddress });

describe("requestUrl", () => {
  it.each(["127.0.0.1", "::ffff:127.0.0.1", "::1"])(
    "honors x-forwarded-proto=https for loopback peer %s",
    (peer) => {
      const resolved = requestUrl(
        makeRequest(
          "http://box.example.ts.net/api/auth/session",
          { host: "box.example.ts.net", "x-forwarded-proto": "https" },
          Option.some(peer),
        ),
      );
      expect(Option.getOrUndefined(resolved)?.toString()).toBe(
        "https://box.example.ts.net/api/auth/session",
      );
    },
  );

  it("ignores x-forwarded-proto=https for non-loopback or absent peer", () => {
    for (const remoteAddress of [Option.some("192.168.1.50"), Option.none<string>()]) {
      const resolved = requestUrl(
        makeRequest(
          "http://192.168.1.10:3773/api/auth/session",
          { host: "192.168.1.10:3773", "x-forwarded-proto": "https" },
          remoteAddress,
        ),
      );
      expect(Option.getOrUndefined(resolved)?.toString()).toBe(
        "http://192.168.1.10:3773/api/auth/session",
      );
    }
  });

  it("preserves native https protocol regardless of remoteAddress", () => {
    const resolved = requestUrl(
      makeRequest(
        "https://192.168.1.10:3773/api/auth/session",
        { host: "192.168.1.10:3773" },
        Option.some("192.168.1.50"),
      ),
    );
    expect(Option.getOrUndefined(resolved)?.toString()).toBe(
      "https://192.168.1.10:3773/api/auth/session",
    );
  });
});
