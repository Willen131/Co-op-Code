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

const htmlWhitespace = /\s{2,}|[^\S ]/gu;

function textContent(html: string) {
  if (!html.includes("<") && !html.includes("&")) return html.trim().replace(htmlWhitespace, " ");
  return html
    .replace(
      /<!--[\s\S]*?-->|<(script|style|template|noscript|svg|nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/giu,
      " ",
    )
    .replace(htmlWhitespace, " ")
    .replace(/<\/(p|li|tr|h[1-6]|div|section)>|<br\s*\/?\s*>/giu, "\n")
    .replace(/<[^>]{0,8192}>/gu, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/giu, (entity: string, code: string) => {
      if (code[0] !== "#") return entities[code] ?? entity;
      const hex = code[1]?.toLowerCase() === "x";
      const value = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
      return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : " ";
    })
    .trim()
    .replace(/\s{2,}|[^\S \n]/gu, (space) => (space.includes("\n") ? "\n" : " "));
}

function researchExcerpt(text: string, query: string): string {
  const limit = 4200;
  const width = 1380;
  if (text.length <= width) return text;
  const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_.-]{2,}/gu))].slice(
    0,
    24,
  );
  if (!terms.length) return text.slice(0, limit);
  const frequencies = new Map<string, number>();
  // ASCII folds preserve offsets. Unicode casing can expand characters or depend on window edges.
  const folded = /\P{ASCII}/u.test(text) ? undefined : text.toLowerCase();
  const passages: Array<{ start: number; passage: string; matches: string[] }> = [];
  // Overlap keeps phrases spanning a window boundary eligible, including in single-line API docs.
  for (let start = 0; start < text.length; start += 1000) {
    const passage =
      folded?.slice(start, start + width) ?? text.slice(start, start + width).toLowerCase();
    const matches = terms.filter((term) => passage.includes(term));
    if (!matches.length) continue;
    passages.push({ start, passage, matches });
    for (const term of matches) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
  }
  const ranked = passages.map(({ start, passage, matches }) => {
    const weight = (term: string) => 1 / frequencies.get(term)!;
    const strongest = matches.reduce((a, b) => (weight(a) >= weight(b) ? a : b));
    const offset = passage.indexOf(strongest);
    return {
      start: Math.max(0, start + offset - 160),
      score: matches.reduce((sum, term) => sum + weight(term), 0),
    };
  });
  const selected: number[] = [];
  for (const { start } of ranked.sort((a, b) => b.score - a.score)) {
    if (selected.every((other) => Math.abs(other - start) >= width)) selected.push(start);
    if (selected.length === 3) break;
  }
  return selected.length
    ? selected.map((start) => text.slice(start, start + width).trim()).join("\n\u2026\n")
    : text.slice(0, limit);
}

export function extractResearchPage(body: string, url: URL, query: string): ResearchPage | null {
  const pageTitle = /<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/iu.exec(body)?.[1];
  const main = /<(?:main|article)\b[^>]*>([\s\S]*?)<\/(?:main|article)>/iu.exec(body)?.[1] ?? body;
  const excerpt = researchExcerpt(textContent(main), query);
  if (excerpt.length < 24 || containsDelegationSecret(excerpt)) return null;
  const title = (textContent(pageTitle ?? "").replaceAll("\n", " ") || url.hostname).slice(0, 256);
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
