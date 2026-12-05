import { describe, expect, it } from "@effect/vitest";
import { classifyMobileRequest } from "./request.ts";

const origin = "https://desktop.test.ts.net";
const mapping = { origin, login: "phone@example.com" };
const headers = {
  host: "desktop.test.ts.net",
  "x-forwarded-host": "desktop.test.ts.net",
  "x-forwarded-proto": "https",
  "tailscale-user-login": "phone@example.com",
};
const request = { headers, peer: "127.0.0.1", method: "GET", mapping };

describe("phone request boundary", () => {
  it("allows the ordinary desktop route with phone access disabled", () => {
    expect(
      classifyMobileRequest({ ...request, headers: { host: "127.0.0.1:3773" }, mapping: null }),
    ).toBe("local");
    expect(classifyMobileRequest({ ...request, mapping: null })).toBe("denied");
  });

  it("accepts the expected private TLS identity and rejects a different peer, host or login", () => {
    expect(classifyMobileRequest(request)).toBe("mobile");
    expect(classifyMobileRequest({ ...request, peer: "100.100.0.4" })).toBe("denied");
    expect(
      classifyMobileRequest({
        ...request,
        headers: { host: "127.0.0.1:3773" },
        peer: undefined,
        mapping: null,
      }),
    ).toBe("denied");
    for (const override of [
      { "tailscale-user-login": "guest@example.com" },
      { "tailscale-user-login": undefined },
      { "tailscale-funnel-request": "?1" },
      { "x-forwarded-proto": "http" },
      { "x-forwarded-host": "another.test.ts.net" },
      { host: "127.0.0.1:3773" },
    ]) {
      expect(classifyMobileRequest({ ...request, headers: { ...headers, ...override } })).toBe(
        "denied",
      );
    }
  });

  it("requires the exact HTTPS origin for mutations and WebSocket upgrades", () => {
    expect(classifyMobileRequest({ ...request, method: "POST" })).toBe("denied");
    expect(
      classifyMobileRequest({ ...request, method: "POST", headers: { ...headers, origin } }),
    ).toBe("mobile");
    expect(
      classifyMobileRequest({
        ...request,
        headers: { ...headers, origin: "https://other.test.ts.net", upgrade: "websocket" },
      }),
    ).toBe("denied");
    expect(
      classifyMobileRequest({
        ...request,
        headers: { ...headers, origin, upgrade: "websocket" },
      }),
    ).toBe("mobile");
  });
});
