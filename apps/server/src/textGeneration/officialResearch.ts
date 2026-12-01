// @effect-diagnostics nodeBuiltinImport:off -- Pin vetted DNS answers to the HTTP connection.
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";
import { Agent, fetch } from "undici";
import { isPublicFaviconHost } from "@coop-code/shared/hostClassification";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { containsDelegationSecret } from "./promptSecrets.ts";

export interface ResearchPage {
  readonly title: string;
  readonly url: string;
  readonly excerpt: string;
}

export class OfficialResearch extends Context.Service<
  OfficialResearch,
  { readonly read: (url: URL, query: string) => Effect.Effect<ResearchPage | null> }
>()("@coop-code/server/textGeneration/officialResearch") {}

const officialStarts = [
  [/\bpython\b/iu, "https://www.python.org/downloads/"],
  [/\bnode(?:\.js|js)\b/iu, "https://nodejs.org/en/download"],
  [/\brust\b/iu, "https://www.rust-lang.org/learn"],
  [/\b(?:go language|golang)\b/iu, "https://go.dev/doc/devel/release"],
  [/\bsqlite\b.*\bwal\b|\bwal\b.*\bsqlite\b/iu, "https://sqlite.org/wal.html"],
  [/\bsqlite\b/iu, "https://sqlite.org/docs.html"],
  [/\bpostgresql\b/iu, "https://www.postgresql.org/docs/"],
  [/\breact\b/iu, "https://react.dev/reference/react"],
  [/\belectron\b/iu, "https://www.electronjs.org/docs/latest/"],
  [/\btypescript\b/iu, "https://www.typescriptlang.org/docs/"],
  [/\bpnpm\b/iu, "https://pnpm.io/installation"],
] as const;

export function publicResearchUrl(raw: string): URL | null {
  const url = URL.parse(raw);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    NodeNet.isIP(url.hostname) ||
    !/^[a-z0-9.-]+$/u.test(url.hostname) ||
    !isPublicFaviconHost(url.hostname) ||
    containsDelegationSecret(raw) ||
    Array.from(url.searchParams).some(
      ([key, value]) =>
        /key|token|password|secret|signature|auth/iu.test(key) || containsDelegationSecret(value),
    )
  )
    return null;
  url.hash = "";
  return url;
}

export function officialResearchStarts(query: string, urls: ReadonlyArray<string> = []) {
  const candidates = [
    ...urls,
    ...officialStarts.filter(([pattern]) => pattern.test(query)).map(([, url]) => url),
  ];
  return [...new Set(candidates)]
    .flatMap((raw) => {
      const url = publicResearchUrl(raw);
      return url ? [url] : [];
    })
    .slice(0, 5);
}

export const readOfficialSources = Effect.fn("OfficialResearch.readSources")(function* (
  read: OfficialResearch["Service"]["read"],
  query: string,
  supplied: ReadonlyArray<string> = [],
) {
  const direct = officialResearchStarts("", supplied);
  const readPages = (urls: ReadonlyArray<URL>) =>
    Effect.forEach(urls, (url) => read(url, query), { concurrency: 3 }).pipe(
      Effect.map((pages) => pages.filter((page) => page !== null)),
    );
  const pages = yield* readPages(direct);
  if (pages.length) return pages;
  const candidates = officialResearchStarts(query, supplied).slice(direct.length);
  return yield* readPages(candidates);
});

const redirectsWithinPublisher = (a: URL, b: URL) =>
  a.hostname.replace(/^www\./u, "") === b.hostname.replace(/^www\./u, "");

export function isOnResearchPublisher(url: URL, starts: ReadonlyArray<URL>) {
  const host = url.hostname.replace(/^www\./u, "");
  const repoPrefix = host === "github.com" ? 3 : host === "api.github.com" ? 4 : 0;
  return starts.some(
    (start) =>
      redirectsWithinPublisher(url, start) &&
      (repoPrefix === 0 ||
        url.pathname.split("/").slice(0, repoPrefix).join("/") ===
          start.pathname.split("/").slice(0, repoPrefix).join("/")),
  );
}

const entities: Record<string, string> = {
  amp: "&",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  nbsp: " ",
};

function textContent(html: string) {
  return html
    .replace(
      /<!--[\s\S]*?-->|<(script|style|template|noscript|svg|nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/giu,
      " ",
    )
    .replace(/\s+/gu, " ")
    .replace(/<\/(p|li|tr|h[1-6]|div|section)>|<br\s*\/?\s*>/giu, "\n")
    .replace(/<[^>]{0,8192}>/gu, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/giu, (entity: string, code: string) => {
      if (code[0] !== "#") return entities[code] ?? entity;
      const hex = code[1]?.toLowerCase() === "x";
      const value = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
      return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : " ";
    })
    .split(/\r?\n/u)
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter(Boolean);
}

export function extractResearchPage(body: string, url: URL, query: string): ResearchPage | null {
  const pageTitle = /<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/iu.exec(body)?.[1];
  const main = /<(?:main|article)\b[^>]*>([\s\S]*?)<\/(?:main|article)>/iu.exec(body)?.[1] ?? body;
  const lines = textContent(main);
  const terms = (query.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}.-]{2,}/gu) ?? []).slice(0, 24);
  const scored = lines
    .map((line, index) => {
      const text = line.toLowerCase();
      return { index, score: terms.filter((term) => text.includes(term)).length };
    })
    .sort((a, b) => b.score - a.score);
  const windows = new Set<number>([0, 1, 2]);
  for (const { index, score } of scored.slice(0, 8)) {
    if (score > 0) for (let n = Math.max(0, index - 1); n <= index + 2; n++) windows.add(n);
  }
  const excerpt = [...windows]
    .sort((a, b) => a - b)
    .map((index) => lines[index] ?? "")
    .join("\n")
    .trim()
    .slice(0, 4200);
  if (excerpt.length < 24 || containsDelegationSecret(excerpt)) return null;
  const title = (textContent(pageTitle ?? "").join(" ") || url.hostname).slice(0, 256);
  return { title: containsDelegationSecret(title) ? url.hostname : title, url: url.href, excerpt };
}

const isDnsAnswer = Schema.is(
  Schema.Struct({
    Status: Schema.Literal(0),
    Answer: Schema.Array(Schema.Struct({ type: Schema.Number, data: Schema.String })),
  }),
);

export function publicDnsAnswers(payload: unknown) {
  if (!isDnsAnswer(payload)) return [];
  const addresses = payload.Answer.filter(({ type }) => type === 1).map(({ data }) => data);
  return addresses.every((address) => NodeNet.isIPv4(address) && isPublicFaviconHost(address))
    ? addresses.map((address) => ({ address, family: 4 }))
    : [];
}

async function resolvePublicAddresses(host: string, signal: AbortSignal) {
  const local = await NodeDnsPromises.lookup(host, { all: true });
  signal.throwIfAborted();
  if (local.every(({ address }) => isPublicFaviconHost(address))) return local;
  // Proxy fake-IP ranges are never used to open the document connection.
  if (!local.some(({ address }) => /^198\.(?:18|19)\./u.test(address))) return [];
  const resolver = new URL("https://one.one.one.one/dns-query");
  resolver.searchParams.set("name", host);
  resolver.searchParams.set("type", "A");
  const reply = await fetch(resolver, {
    headers: { accept: "application/dns-json" },
    redirect: "error",
    signal,
  });
  if (!reply.ok) {
    await reply.body?.cancel();
    return [];
  }
  const payload: unknown = await reply.json();
  return publicDnsAnswers(payload);
}

async function readPage(
  start: URL,
  query: string,
  signal: AbortSignal,
): Promise<ResearchPage | null> {
  let url = publicResearchUrl(start.href);
  for (let redirects = 0; url && redirects <= 3; redirects++) {
    const addresses = await resolvePublicAddresses(url.hostname, signal);
    if (!addresses.length) return null;
    const agent = new Agent({
      connect: {
        lookup: (_hostname, options, callback) => {
          const candidates = options.family
            ? addresses.filter((address) => address.family === options.family)
            : addresses;
          const address = candidates[0];
          if (!address) {
            callback(new Error("No vetted address for the requested family"), "", 0);
          } else if (options.all) {
            callback(null, candidates);
          } else {
            callback(null, address.address, address.family);
          }
        },
      },
    });
    try {
      const response = await fetch(url, {
        dispatcher: agent,
        redirect: "manual",
        signal,
        headers: {
          "user-agent": "Co-op-Code-Research/1.0",
          accept: "text/html, text/plain, application/json",
        },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        const next = location ? publicResearchUrl(new URL(location, url).href) : null;
        if (!next || !isOnResearchPublisher(next, [start])) return null;
        url = next;
        continue;
      }
      const type = response.headers.get("content-type") || "";
      if (
        !response.ok ||
        !response.body ||
        !/^(text\/(html|plain|markdown)|application\/(json|xhtml\+xml))\b/iu.test(type)
      ) {
        await response.body?.cancel();
        return null;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let html = "";
      let bytes = 0;
      try {
        while (bytes < 512_000) {
          const chunk = await reader.read();
          if (chunk.done) break;
          html += decoder.decode(chunk.value.subarray(0, 512_000 - bytes), { stream: true });
          bytes += chunk.value.byteLength;
        }
        return extractResearchPage(html + decoder.decode(), url, query);
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    } finally {
      await agent.destroy();
    }
  }
  return null;
}

const liveOfficialResearch = OfficialResearch.of({
  read: Effect.fn("OfficialResearch.read")(
    (url, query) =>
      Effect.tryPromise({
        try: (signal) => readPage(url, query, signal),
        catch: (cause) => {
          const error =
            cause instanceof Error && cause.cause instanceof Error ? cause.cause : cause;
          if (!(error instanceof Error)) return "unknown";
          return "code" in error && typeof error.code === "string" ? error.code : error.name;
        },
      }).pipe(
        Effect.catch((reason) =>
          Effect.logDebug("Official research fetch failed", { host: url.hostname, reason }).pipe(
            Effect.as(null),
          ),
        ),
      ),
    Effect.timeoutOption("8 seconds"),
    Effect.map((result) => (result._tag === "Some" ? result.value : null)),
  ),
});
export const layer = Layer.succeed(OfficialResearch, liveOfficialResearch);
