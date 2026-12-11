import { isLocalLoopbackHost } from "@coop-code/shared/hostClassification";
import * as Option from "effect/Option";
import { HttpServerRequest } from "effect/http";

const isLoopbackPeer = (request: HttpServerRequest.HttpServerRequest): boolean => {
  const peer = Option.getOrUndefined(request.remoteAddress);
  if (peer === undefined) return false;
  return isLocalLoopbackHost(peer.startsWith("::ffff:") ? peer.slice(7) : peer);
};

/**
 * `HttpServerRequest.toURL` that honors `X-Forwarded-Proto: https` from loopback
 * TLS-terminating proxies (Tailscale Serve, tunnels) for OAuth, DPoP and pairing URLs.
 */
export const requestUrl = (request: HttpServerRequest.HttpServerRequest): Option.Option<URL> =>
  HttpServerRequest.toURL(
    request.headers["x-forwarded-proto"] === "https" &&
      request.protocol !== "https" &&
      isLoopbackPeer(request)
      ? request.modify({ protocol: "https" })
      : request,
  );
