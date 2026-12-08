// @effect-diagnostics nodeBuiltinImport:off
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";

import { OrchestratorMcpFailure } from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as McpToolAccess from "../McpToolAccess.ts";

const DEFAULT_MAX_CHARS = 16_000;
const HARD_MAX_CHARS = 32_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 131_072;
const MAX_REDIRECTS = 4;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
]);

function parseIpv4Octets(raw: string): readonly [number, number, number, number] | null {
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const octets: Array<number> = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const value = Number.parseInt(part, 10);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isBlockedIpv4Octets(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Groups(raw: string): ReadonlyArray<number> | null {
  let working = raw;
  if (working.includes(".")) {
    const lastColon = working.lastIndexOf(":");
    if (lastColon === -1) return null;
    const ipv4 = parseIpv4Octets(working.slice(lastColon + 1));
    if (ipv4 === null) return null;
    const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const doubleColonParts = working.split("::");
  if (doubleColonParts.length > 2) return null;
  let tokens: ReadonlyArray<string>;
  if (doubleColonParts.length === 2) {
    const left = doubleColonParts[0] ? doubleColonParts[0].split(":") : [];
    const right = doubleColonParts[1] ? doubleColonParts[1].split(":") : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    tokens = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  } else {
    tokens = working.split(":");
    if (tokens.length !== 8) return null;
  }
  const groups: Array<number> = [];
  for (const token of tokens) {
    if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
    groups.push(Number.parseInt(token, 16));
  }
  return groups;
}

export function isBlockedSsrfIpAddress(ip: string): boolean {
  const cleaned =
    ip
      .trim()
      .replace(/^\[|\]$/g, "")
      .split("%")[0]
      ?.trim() ?? "";
  if (cleaned.length === 0) return true;
  const ipv4 = parseIpv4Octets(cleaned);
  if (ipv4 !== null) {
    return isBlockedIpv4Octets(ipv4);
  }
  const groups = parseIpv6Groups(cleaned);
  if (groups === null) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    if (g6 === 0 && (g7 === 0 || g7 === 1)) return true;
    return isBlockedIpv4Octets([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isBlockedIpv4Octets([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isBlockedIpv4Octets([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
  }
  if ((g0 & 0xfe00) === 0xfc00) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  if ((g0 & 0xff00) === 0xff00) return true;
  return false;
}

export function isBlockedSsrfHostname(hostname: string): boolean {
  const unbracketed = hostname
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/\.+$/, "");
  if (unbracketed.length === 0) return true;
  if (BLOCKED_HOSTNAMES.has(unbracketed)) return true;
  if (
    unbracketed.endsWith(".localhost") ||
    unbracketed.endsWith(".local") ||
    unbracketed.endsWith(".internal")
  ) {
    return true;
  }
  if (NodeNet.isIP(unbracketed) !== 0) {
    return isBlockedSsrfIpAddress(unbracketed);
  }
  return false;
}

export function validateSafeHttpUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported URL protocol "${parsed.protocol}"; only http and https are allowed.`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Credentials in URL are not allowed.");
  }
  if (isBlockedSsrfHostname(parsed.hostname)) {
    throw new Error(`Blocked SSRF target hostname "${parsed.hostname}".`);
  }
  return parsed;
}

export type DnsLookupFn = (
  hostname: string,
  options: { readonly all: true },
) => Promise<ReadonlyArray<{ readonly address: string; readonly family: number }>>;

export interface FetchSafeReadOnlyUrlInput {
  readonly url: string;
  readonly maxChars?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly lookup?: DnsLookupFn | undefined;
  readonly fetchImpl?: typeof globalThis.fetch | undefined;
}

export interface FetchSafeReadOnlyUrlResult {
  readonly url: string;
  readonly status: number;
  readonly contentType: string;
  readonly truncated: boolean;
  readonly content: string;
}

function stripHtmlScriptAndStyle(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<{ readonly text: string; readonly bytesTruncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    const bytesTruncated = buffer.byteLength > maxBytes;
    const sliced = bytesTruncated ? buffer.subarray(0, maxBytes) : buffer;
    return { text: sliced.toString("utf8"), bytesTruncated };
  }
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  let bytesTruncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        bytesTruncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return { text: Buffer.concat(chunks).toString("utf8"), bytesTruncated };
}

async function resolveAndCheckUrl(rawUrl: string, lookupFn: DnsLookupFn): Promise<URL> {
  const parsed = validateSafeHttpUrl(rawUrl);
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (NodeNet.isIP(host) !== 0) {
    if (isBlockedSsrfIpAddress(host)) {
      throw new Error(`Blocked SSRF target IP "${host}".`);
    }
    return parsed;
  }
  let records: ReadonlyArray<{ readonly address: string; readonly family: number }>;
  try {
    records = await lookupFn(host, { all: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Network unreachable for ${parsed.toString()}: ${reason}`, { cause: error });
  }
  if (records.length === 0) {
    throw new Error(`Network unreachable for ${parsed.toString()}: no DNS records found`);
  }
  for (const record of records) {
    if (isBlockedSsrfIpAddress(record.address)) {
      throw new Error(`Blocked SSRF target IP "${record.address}" resolved for "${host}".`);
    }
  }
  return parsed;
}

export async function fetchSafeReadOnlyUrl(
  input: FetchSafeReadOnlyUrlInput,
): Promise<FetchSafeReadOnlyUrlResult> {
  const maxChars = Math.max(
    1,
    Math.min(Math.floor(input.maxChars ?? DEFAULT_MAX_CHARS), HARD_MAX_CHARS),
  );
  const timeoutMs = Math.max(
    1,
    Math.min(Math.floor(input.timeoutMs ?? DEFAULT_TIMEOUT_MS), MAX_TIMEOUT_MS),
  );
  const lookupFn: DnsLookupFn =
    input.lookup ?? ((hostname, options) => NodeDnsPromises.lookup(hostname, options));
  const fetchFn = input.fetchImpl ?? globalThis.fetch;

  let currentUrlStr = input.url;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const currentUrl = await resolveAndCheckUrl(currentUrlStr, lookupFn);
    let response: Response;
    try {
      response = await fetchFn(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          accept: "text/plain, text/markdown, text/html, application/json;q=0.9, */*;q=0.5",
        },
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Network unreachable for ${currentUrl.toString()}: ${reason}`, {
        cause: error,
      });
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location) {
        return {
          url: currentUrl.toString(),
          status: response.status,
          contentType: response.headers.get("content-type") ?? "",
          truncated: false,
          content: "",
        };
      }
      if (redirects >= MAX_REDIRECTS) {
        throw new Error(`Too many redirects (max ${MAX_REDIRECTS}) while fetching ${input.url}`);
      }
      currentUrlStr = new URL(location, currentUrl).toString();
      continue;
    }

    const { text: rawText, bytesTruncated } = await readBoundedText(response, MAX_RESPONSE_BYTES);
    const contentType = response.headers.get("content-type") ?? "";
    const processed = contentType.toLowerCase().includes("text/html")
      ? stripHtmlScriptAndStyle(rawText)
      : rawText;
    const truncated = bytesTruncated || processed.length > maxChars;
    const content = processed.length > maxChars ? processed.slice(0, maxChars) : processed;
    return {
      url: currentUrl.toString(),
      status: response.status,
      contentType,
      truncated,
      content,
    };
  }
  throw new Error(`Too many redirects (max ${MAX_REDIRECTS}) while fetching ${input.url}`);
}

export const ReadonlyWebFetchTool = Tool.make("coop_web_fetch", {
  description: "Fetch a public http(s) URL (read-only GET).",
  parameters: Schema.Struct({
    url: Schema.String,
    maxChars: Schema.optional(Schema.Int),
  }),
  success: Schema.Struct({
    url: Schema.String,
    status: Schema.Number,
    contentType: Schema.String,
    truncated: Schema.Boolean,
    content: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const ReadonlyWebFetchToolkit = Toolkit.make(ReadonlyWebFetchTool);

export const layerReadonlyWebFetchHandlers = McpToolAccess.toLayer(ReadonlyWebFetchToolkit, {
  coop_web_fetch: McpToolAccess.reads((input) =>
    Effect.tryPromise({
      try: () => fetchSafeReadOnlyUrl(input),
      catch: (error) =>
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: error instanceof Error ? error.message : String(error),
        }),
    }),
  ),
});
