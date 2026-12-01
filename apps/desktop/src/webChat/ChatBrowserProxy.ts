import { ChatBrowserProxy, type ChatBrowserProxyCheckResult } from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as NetService from "@coop-code/shared/Net";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Electron from "electron";

const checkTimeout = "8 seconds";
const isChatBrowserProxy = Schema.is(ChatBrowserProxy);
const queryWindowsProxy = ChildProcess.make(
  "reg.exe",
  [
    "query",
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
    "/v",
    "ProxyServer",
  ],
  { stdin: "ignore", stderr: "ignore", windowsHide: true },
);

export function fixedChatBrowserProxy(address: string): Electron.ProxyConfig {
  return { mode: "fixed_servers", proxyRules: "http://" + address };
}

export function parseWindowsChatProxyAddress(output: string): string | null {
  const saved = /^\s*ProxyServer[\t ]+REG_SZ[\t ]+([^\r\n]+)/im.exec(output)?.[1]?.trim();
  if (!saved) return null;

  const entries = saved.split(";").map((entry) => entry.trim());
  const https = entries.find((entry) => /^https=/i.test(entry));
  const http = entries.find((entry) => /^http=/i.test(entry));
  const address = (https?.slice(6) ?? http?.slice(5) ?? saved).trim().replace(/^http:\/\//i, "");
  return address !== "" && isChatBrowserProxy(address) ? address : null;
}

export const detectWindowsChatBrowserProxy = Effect.fn("desktop.chatBrowserProxy.detectWindows")(
  function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const net = yield* NetService.NetService;
    const address = yield* spawner.string(queryWindowsProxy).pipe(
      Effect.map(parseWindowsChatProxyAddress),
      Effect.timeout(checkTimeout),
      Effect.orElseSucceed(() => null),
    );
    if (address === null) return null;
    const colon = address.lastIndexOf(":");
    const host = address.slice(0, colon).replace(/^\[|\]$/g, "");
    const port = Number(address.slice(colon + 1));
    return (yield* net.hasListenerOnHost(port, host)) ? address : null;
  },
);

function classifyRoute(rules: string, manual: boolean): ChatBrowserProxyCheckResult["route"] {
  const route = rules.trim().split(/[;\s]/u, 1)[0]?.toUpperCase();
  if (route === "DIRECT") return "direct";
  if (route && /^(PROXY|HTTPS|SOCKS|SOCKS4|SOCKS5|QUIC)$/.test(route)) {
    return manual ? "manual" : "system";
  }
  return "unknown";
}

const probeTarget = Effect.fn("desktop.chatBrowserProxy.probeTarget")(function* (
  network: Pick<Electron.Session, "resolveProxy" | "fetch">,
  url: string,
  manual: boolean,
): Effect.fn.Return<ChatBrowserProxyCheckResult> {
  const [resolved, response] = yield* Effect.all(
    [
      Effect.promise(() => network.resolveProxy(url).catch(() => "")).pipe(
        Effect.timeoutOption(checkTimeout),
      ),
      Effect.promise((signal) =>
        network
          .fetch(url, {
            method: "HEAD",
            credentials: "omit",
            redirect: "manual",
            cache: "no-store",
            signal,
          })
          .then(
            (response) => {
              void response.body?.cancel().catch(() => {});
              const status = response.status;
              const outcome =
                status === 407
                  ? "proxyAuthRequired"
                  : status === 404 || status === 410
                    ? "notFound"
                    : "reachable";
              return { outcome, httpStatus: status || null } as const;
            },
            (error: unknown) => ({
              outcome:
                error instanceof Error &&
                /\bERR_NAME_(?:NOT_RESOLVED|RESOLUTION_FAILED)\b/u.test(error.message)
                  ? ("domainNotFound" as const)
                  : ("unreachable" as const),
              httpStatus: null,
            }),
          ),
      ).pipe(Effect.timeoutOption(checkTimeout)),
    ],
    { concurrency: "unbounded" },
  );

  return {
    url,
    route: classifyRoute(
      Option.getOrElse(resolved, () => ""),
      manual,
    ),
    ...Option.getOrElse(response, () => ({ outcome: "timeout" as const, httpStatus: null })),
  };
});

export const probeChatBrowserConnection = Effect.fn("desktop.chatBrowserProxy.probe")(function* (
  network: Pick<Electron.Session, "resolveProxy" | "fetch">,
  urls: readonly string[],
  manual: boolean,
) {
  return yield* Effect.forEach([...new Set(urls)], (url) => probeTarget(network, url, manual), {
    concurrency: 4,
  });
});
