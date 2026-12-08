import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@coop-code/contracts";
import {
  fetchSafeReadOnlyUrl,
  isBlockedSsrfHostname,
  isBlockedSsrfIpAddress,
  ReadonlyWebFetchTool,
  validateSafeHttpUrl,
} from "./readonlyWebFetch.ts";

it("blocks loopback, RFC1918, link-local, CGNAT, multicast, reserved, and IPv6/mapped SSRF IPs", () => {
  for (const blocked of [
    "",
    "not-an-ip",
    "127.0.0.1",
    "127.255.255.254",
    "10.0.0.1",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "0.0.0.0",
    "0.1.2.3",
    "100.64.0.1",
    "100.127.255.254",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fc00::1",
    "fd12:3456:789a::1",
    "fe80::1",
    "fe80::1%eth0",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:10.0.0.1",
    "::ffff:a00:1",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "[::ffff:192.168.1.5]",
    "64:ff9b::127.0.0.1",
  ]) {
    expect(isBlockedSsrfIpAddress(blocked), blocked).toBe(true);
  }

  for (const allowed of [
    "93.184.216.34",
    "1.1.1.1",
    "8.8.8.8",
    "172.15.255.255",
    "172.32.0.1",
    "100.63.255.255",
    "100.128.0.1",
    "2606:2800:220:1:248:1893:25c8:1946",
    "::ffff:93.184.216.34",
  ]) {
    expect(isBlockedSsrfIpAddress(allowed), allowed).toBe(false);
  }
});

it("blocks local/internal/metadata hostnames, credentials, and non-http protocols", () => {
  for (const host of [
    "",
    "localhost",
    "LOCALHOST.",
    "sub.localhost",
    "printer.local",
    "service.internal",
    "metadata",
    "metadata.google.internal",
    "127.0.0.1",
    "[::1]",
  ]) {
    expect(isBlockedSsrfHostname(host), host).toBe(true);
  }
  expect(isBlockedSsrfHostname("example.com")).toBe(false);
  expect(isBlockedSsrfHostname("docs.github.com")).toBe(false);

  expect(() => validateSafeHttpUrl("file:///etc/passwd")).toThrow(/http and https/i);
  expect(() => validateSafeHttpUrl("ftp://example.com/a")).toThrow(/http and https/i);
  expect(() => validateSafeHttpUrl("https://user:pass@example.com/")).toThrow(/Credentials/i);
  expect(() => validateSafeHttpUrl("http://169.254.169.254/latest/meta-data")).toThrow(/SSRF/i);
  expect(() => validateSafeHttpUrl("http://2130706433/")).toThrow(/SSRF/i);
  expect(() => validateSafeHttpUrl("http://[::ffff:127.0.0.1]/")).toThrow(/SSRF/i);
  expect(validateSafeHttpUrl("https://example.com/docs").hostname).toBe("example.com");
});

it("rejects DNS rebinding to private IPs and re-validates redirect targets", async () => {
  await expect(
    fetchSafeReadOnlyUrl({
      url: "https://rebind.example.com/",
      lookup: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.5", family: 4 },
      ],
      fetchImpl: async () => {
        throw new Error("should not fetch");
      },
    }),
  ).rejects.toThrow(/Blocked SSRF/i);

  const seenUrls: Array<string> = [];
  await expect(
    fetchSafeReadOnlyUrl({
      url: "https://public.example.com/start",
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async (input) => {
        seenUrls.push(String(input));
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data" },
        });
      },
    }),
  ).rejects.toThrow(/Blocked SSRF/i);
  expect(seenUrls).toEqual(["https://public.example.com/start"]);

  await expect(
    fetchSafeReadOnlyUrl({
      url: "https://loop.example.com/0",
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async (input) => {
        const idx = Number(String(input).split("/").pop() ?? "0");
        return new Response(null, {
          status: 302,
          headers: { location: `https://loop.example.com/${idx + 1}` },
        });
      },
    }),
  ).rejects.toThrow(/Too many redirects/i);
});

it("follows valid redirects, strips HTML script/style, enforces 128KiB & maxChars caps, and reports offline errors", async () => {
  const result = await fetchSafeReadOnlyUrl({
    url: "https://docs.example.com/old",
    maxChars: 40,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchImpl: async (input) => {
      if (String(input).endsWith("/old")) {
        return new Response(null, { status: 301, headers: { location: "/new" } });
      }
      return new Response(
        "<html><head><style>.x{color:red}</style><script>alert(1)</script></head><body><h1>Title</h1><p>Hello public world from docs!</p></body></html>",
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    },
  });
  expect(result.url).toBe("https://docs.example.com/new");
  expect(result.status).toBe(200);
  expect(result.content).toContain("Title");
  expect(result.content).toContain("Hello public world");
  expect(result.content).not.toContain("alert(1)");
  expect(result.content).not.toContain("color:red");
  expect(result.content.length).toBeLessThanOrEqual(40);

  const oversized = await fetchSafeReadOnlyUrl({
    url: "https://big.example.com/file.txt",
    maxChars: 32_000,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchImpl: async () =>
      new Response("a".repeat(200_000), { status: 200, headers: { "content-type": "text/plain" } }),
  });
  expect(oversized.truncated).toBe(true);
  expect(oversized.content.length).toBe(32_000);

  await expect(
    fetchSafeReadOnlyUrl({
      url: "https://offline.example.com/",
      lookup: async () => {
        throw new Error("ENOTFOUND offline.example.com");
      },
    }),
  ).rejects.toThrow(/Network unreachable for https:\/\/offline\.example\.com\/: ENOTFOUND/);
});

it.effect(
  "registers coop_web_fetch in McpHttpServer and returns structured error on SSRF target",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      expect(ReadonlyWebFetchTool.name).toBe("coop_web_fetch");
      expect(server.tools.some(({ tool }) => tool.name === "coop_web_fetch")).toBe(true);
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId: EnvironmentId.make("env-web-fetch"),
        requestNamespace: "ns-web-fetch",
        thread: {
          threadId: ThreadId.make("thread-web-fetch"),
          providerSessionId: "session-web-fetch",
          providerInstanceId: ProviderInstanceId.make("codex"),
          readOnly: true,
          mountedProfile: { tier: "readonly_leaf", prewarmedGroups: [] },
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const client = McpSchema.McpServerClient.of({
        clientId: 1,
        clientCapabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
        protocolVersion: "2025-06-18",
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
        getClient: Effect.die("unused"),
      });
      const res = yield* server
        .callTool({ name: "coop_web_fetch", arguments: { url: "http://127.0.0.1:8080/secret" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(res.isError).toBe(true);
      const text = res.content[0]?.type === "text" ? res.content[0].text : "";
      expect(text).toContain("Blocked SSRF");
    }).pipe(
      Effect.provide(
        McpHttpServer.layerReadonlyWebFetchToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        ),
      ),
    ),
);
