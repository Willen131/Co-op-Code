import { isLocalLoopbackHost } from "@coop-code/shared/hostClassification";

type Headers = Readonly<Record<string, string | undefined>>;

let cachedMappingOrigin: string | undefined;
let cachedMappingHost: string | undefined;

function mappingHost(origin: string): string {
  if (origin !== cachedMappingOrigin) {
    cachedMappingHost = new URL(origin).host;
    cachedMappingOrigin = origin;
  }
  return cachedMappingHost!;
}

export function isMobileTransport(headers: Headers): boolean {
  return headers["tailscale-user-login"] !== undefined;
}

export function classifyMobileRequest(input: {
  readonly headers: Headers;
  readonly peer: string | undefined;
  readonly method: string;
  readonly mapping: { readonly origin: string; readonly login: string } | null;
}): "local" | "mobile" | "denied" {
  const { headers, peer, method, mapping } = input;
  const host = headers.host?.toLowerCase();
  if (peer === undefined || !isLocalLoopbackHost(peer.startsWith("::ffff:") ? peer.slice(7) : peer))
    return "denied";
  if (
    host &&
    /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/u.test(host) &&
    headers["x-forwarded-proto"] === undefined &&
    headers["x-forwarded-host"] === undefined &&
    headers["x-forwarded-for"] === undefined &&
    !isMobileTransport(headers)
  )
    return "local";
  if (
    !mapping ||
    host !== mappingHost(mapping.origin) ||
    headers["tailscale-funnel-request"] !== undefined ||
    headers["x-forwarded-proto"] !== "https" ||
    headers["tailscale-user-login"]?.toLowerCase() !== mapping.login ||
    (headers["x-forwarded-host"] !== undefined && headers["x-forwarded-host"] !== host)
  )
    return "denied";
  const requiresOrigin =
    headers.upgrade?.toLowerCase() === "websocket" || (method !== "GET" && method !== "HEAD");
  if ((requiresOrigin || headers.origin !== undefined) && headers.origin !== mapping.origin)
    return "denied";
  return "mobile";
}
