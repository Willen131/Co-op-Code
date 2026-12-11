import { requestUrl } from "../requestUrl.ts";
// Loopback-only hubs expose shell execution or unauthenticated actions.
// Proxy with environment read scope for streams and operate scope for input and tuning.
import { AuthOrchestrationReadScope, AuthOrchestrationOperateScope } from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import {
  HttpClient,
  HttpClientRequest,
  HttpMethod,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as Socket from "effect/socket/Socket";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeSocket from "@effect/platform-node/NodeSocket";

import { authenticateMediaRequest, failEnvironmentInternal } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as MobileAccess from "../mobileAccess/MobileAccess.ts";
import { isMobileTransport } from "../mobileAccess/request.ts";
import * as DeviceService from "./DeviceService.ts";
import { repeatStillFrame } from "./mjpegStillFrame.ts";

const ALLOWED_PATHS: ReadonlyArray<RegExp> = [
  /^\/api\/devices$/,
  /^\/vendor\/serve-sim\/api$/,
  /^\/vendor\/serve-sim\/api\/screenshot$/,
  /^\/vendor\/serve-sim\/api\/event-log(\/events)?$/,
  /^\/vendor\/serve-sim\/helper\/(?!\.\.?\/)[A-Za-z0-9._-]+\/(stream\.mjpeg|stream\.avcc|config|health|ax|foreground)$/,
  /^\/vendor\/serve-sim\/helper\/(?!\.\.?\/)[A-Za-z0-9._-]+\/panel\/(1|3)\/stream\.avcc$/,
  /^\/vendor\/serve-sim\/helper\/(?!\.\.?\/)[A-Za-z0-9._-]+\/webrtc\/(offer|close)$/,
  /^\/vendor\/serve-sim\/appstate$/,
  /^\/vendor\/serve-emu\/api$/,
  /^\/vendor\/serve-emu\/api\/(devices|screenshot|stream-mode|stream-settings|accessibility|fold)$/,
  /^\/vendor\/serve-emu\/health$/,
];

// Paths that take methods besides GET; one missing from ALLOWED_PATHS takes no GET.
const MUTABLE_PATHS: ReadonlyArray<RegExp> = [
  /^\/vendor\/serve-sim\/api\/screenshot$/,
  // WebRTC signalling: opening and closing a view of the stream, so read scope.
  /^\/vendor\/serve-sim\/helper\/(?!\.\.?\/)[A-Za-z0-9._-]+\/webrtc\/(offer|close)$/,
  /^\/vendor\/serve-emu\/webrtc\/(offer|close)$/,
  /^\/vendor\/serve-emu\/api\/(screenshot|stream-mode|stream-settings)$/,
  /^\/vendor\/serve-emu\/api\/fold$/,
];

const MAX_CONCURRENT_DEVICE_HUB_REQUESTS = 32;
export const MAX_DEVICE_HUB_BODY_BYTES = 1024 * 1024;

const normalizeHubPath = (rawPath: string): string | null => {
  if (!rawPath.startsWith("/") || /%2f|%5c|%00|\\/i.test(rawPath)) return null;
  if (rawPath === "/") return "/";
  const decoded: Array<string> = [];
  for (const segment of rawPath.slice(1).split("/")) {
    if (segment.length === 0) return null;
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (
      value.length === 0 ||
      value === "." ||
      value === ".." ||
      value.includes("/") ||
      value.includes("\\") ||
      value.includes("\0")
    ) {
      return null;
    }
    decoded.push(value);
  }
  return `/${decoded.join("/")}`;
};

const ALLOWED_WS_PATHS: ReadonlyArray<RegExp> = [
  /^\/api\/devices\/ws$/,
  /^\/vendor\/serve-sim\/helper\/ws$/,
  /^\/vendor\/serve-emu\/ws$/,
];

const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
  "cookie",
  "authorization",
  "dpop",
  "content-length",
  "accept-encoding",
  // The client's HTTPS hop makes the hub reject our loopback Origin over Coop Connect.
  "x-forwarded-proto",
]);

const isWebSocketUpgrade = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers.upgrade?.toLowerCase() === "websocket";

const forwardHeaders = (request: HttpServerRequest.HttpServerRequest, origin: string) => {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (DROPPED_REQUEST_HEADERS.has(name) || value === undefined) continue;
    headers[name] = value;
  }
  // serve-emu refuses mutations whose Origin differs from the request origin.
  if (request.headers.origin !== undefined) headers.origin = origin;
  return headers;
};

// Effect drops its listeners before closing a socket that is still connecting, and `ws` then
// emits an `error` nobody handles, which exits the server.
export const upstreamWebSocketConstructor = Layer.effect(
  Socket.WebSocketConstructor,
  Effect.gen(function* () {
    const make = yield* Socket.WebSocketConstructor;
    return (url, options) => {
      const socket = make(url, options);
      socket.addEventListener("error", () => undefined);
      return socket;
    };
  }),
).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor));

const proxyWebSocket = Effect.fn("DeviceHubProxy.proxyWebSocket")(function* (
  request: HttpServerRequest.HttpServerRequest,
  upstreamUrl: string,
  protocols: ReadonlyArray<string> = [],
  headers: Readonly<Record<string, string>> = {},
) {
  const transport = NodeHttpServerRequest.toIncomingMessage(request).socket;
  const client = yield* request.upgrade;
  const upstream = yield* Socket.makeWebSocket(upstreamUrl, {
    openTimeout: "10 seconds",
    ...(protocols.length > 0 ? { protocols: [...protocols] } : {}),
    ...(Object.keys(headers).length > 0 ? { headers: { ...headers } } : {}),
  }).pipe(Effect.provide(upstreamWebSocketConstructor));
  yield* Effect.scoped(
    Effect.gen(function* () {
      const writeToClient = yield* client.writer;
      const writeToUpstream = yield* upstream.writer;
      return yield* Effect.raceFirst(
        pumpFrames(upstream, writeToClient),
        pumpFrames(client, writeToUpstream),
      );
    }),
  ).pipe(
    Effect.onInterrupt(() => Effect.sync(() => transport.destroy())),
    Effect.ignoreCause,
  );
  return HttpServerResponse.empty();
});

const pumpFrames =
  /* Frame pumping runs continuously; a span per frame stream adds no diagnostic value. */
  Effect.fnUntraced(function* (source: Socket.Socket, sink: Socket.Writer) {
    const { pull } = yield* source.reader;
    while (true) {
      yield* sink.writeAll(yield* pull);
    }
  });

const readBoundedBody = Effect.fn("DeviceHubProxy.readBoundedBody")(function* (
  request: HttpServerRequest.HttpServerRequest,
  maxBodyBytes: number,
) {
  const declaredLength = request.headers["content-length"];
  if (declaredLength !== undefined) {
    const parsed = Number(declaredLength);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > maxBodyBytes) {
      return Option.none<Uint8Array>();
    }
  }
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  let exceeded = false;
  yield* Stream.runForEach(
    request.stream.pipe(
      Stream.takeWhile((chunk) => {
        total += chunk.byteLength;
        if (total > maxBodyBytes) {
          exceeded = true;
          return false;
        }
        return true;
      }),
    ),
    (chunk) =>
      Effect.sync(() => {
        chunks.push(chunk);
      }),
  );
  if (exceeded) return Option.none<Uint8Array>();
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return Option.some(merged);
});

const proxyHttp = Effect.fn("DeviceHubProxy.proxyHttp")(function* (
  request: HttpServerRequest.HttpServerRequest,
  upstreamUrl: string,
  invalidated: Effect.Effect<void>,
  maxBodyBytes: number,
  transferRelease: () => Effect.Effect<void>,
  extraHeaders: Readonly<Record<string, string>> = {},
) {
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const method = request.method;
  if (!HttpMethod.isHttpMethod(method)) {
    return HttpServerResponse.text("Method Not Allowed", { status: 405 });
  }
  const bodyBytes =
    method === "GET" || method === "HEAD"
      ? undefined
      : yield* readBoundedBody(request, maxBodyBytes);
  if (bodyBytes !== undefined && Option.isNone(bodyBytes)) {
    return HttpServerResponse.text("Payload Too Large", { status: 413 });
  }
  const upstreamRequest = HttpClientRequest.make(method)(upstreamUrl).pipe(
    HttpClientRequest.setHeaders({
      ...forwardHeaders(request, new URL(upstreamUrl).origin),
      ...extraHeaders,
    }),
    bodyBytes === undefined || Option.isNone(bodyBytes)
      ? (self) => self
      : // Preserve application/json content-type for serve-sim WebRTC offers.
        HttpClientRequest.bodyUint8Array(bodyBytes.value, request.headers["content-type"]),
  );
  const response = yield* httpClient.execute(upstreamRequest);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers)) {
    // A cookie from an upstream such as an Expo Simulators session's preview host would land on Coop's origin.
    if (
      name === "content-encoding" ||
      name === "transfer-encoding" ||
      name === "connection" ||
      name === "set-cookie"
    ) {
      continue;
    }
    if (value !== undefined) headers[name] = value;
  }
  // Long-lived MJPEG and AVCC responses must not be buffered by compression.
  headers["cache-control"] = "no-store, no-transform";
  headers["x-content-type-options"] = "nosniff";
  headers["referrer-policy"] = "no-referrer";
  headers["content-security-policy"] = "sandbox";
  const body = headers["content-type"]?.startsWith("multipart/x-mixed-replace")
    ? repeatStillFrame(response.stream)
    : response.stream;
  const release = transferRelease();
  return HttpServerResponse.stream(
    body.pipe(Stream.interruptWhen(invalidated), Stream.ensuring(release)),
    {
      status: response.status,
      headers,
      ...(headers["content-type"] ? { contentType: headers["content-type"] } : {}),
    },
  );
});

export const makeLayer = (options?: {
  readonly maxConcurrentRequests?: number;
  readonly maxBodyBytes?: number;
}) => {
  const maxConcurrentRequests =
    options?.maxConcurrentRequests ?? MAX_CONCURRENT_DEVICE_HUB_REQUESTS;
  const maxBodyBytes = options?.maxBodyBytes ?? MAX_DEVICE_HUB_BODY_BYTES;
  return Layer.unwrap(
    Effect.sync(() => {
      let activeRequests = 0;
      const handler = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = requestUrl(request);
        if (Option.isNone(url)) {
          return HttpServerResponse.text("Bad Request", { status: 400 });
        }
        const pathname = url.value.pathname;
        if (
          pathname !== DeviceService.DEVICE_HUB_ROUTE_PREFIX &&
          !pathname.startsWith(`${DeviceService.DEVICE_HUB_ROUTE_PREFIX}/`)
        ) {
          return HttpServerResponse.text("Not Found", { status: 404 });
        }
        const hubPath = normalizeHubPath(
          pathname.slice(DeviceService.DEVICE_HUB_ROUTE_PREFIX.length) || "/",
        );
        if (hubPath === null) {
          return HttpServerResponse.text("Not Found", { status: 404 });
        }
        const upgrade = isWebSocketUpgrade(request);
        const matches = (paths: ReadonlyArray<RegExp>) =>
          paths.some((pattern) => pattern.test(hubPath));
        const allowed = upgrade
          ? matches(ALLOWED_WS_PATHS)
          : matches(ALLOWED_PATHS) || matches(MUTABLE_PATHS);
        if (!allowed) {
          return HttpServerResponse.text("Not Found", { status: 404 });
        }
        const readOnly = request.method === "GET" || request.method === "HEAD";
        if (!upgrade && !matches(readOnly ? ALLOWED_PATHS : MUTABLE_PATHS)) {
          return HttpServerResponse.text("Method Not Allowed", { status: 405 });
        }
        const controlsDevice =
          (upgrade && hubPath !== "/api/devices/ws") ||
          (!readOnly && /\/api\/(stream-(mode|settings)|fold)$/.test(hubPath));
        const session = yield* authenticateMediaRequest(
          controlsDevice ? AuthOrchestrationOperateScope : AuthOrchestrationReadScope,
        );
        if (activeRequests >= maxConcurrentRequests) {
          return HttpServerResponse.text("Too Many Requests", { status: 429 });
        }
        activeRequests += 1;
        let released = false;
        let transferred = false;
        const release = Effect.sync(() => {
          if (released) return;
          released = true;
          activeRequests = Math.max(0, activeRequests - 1);
        });
        const transferRelease = () => {
          transferred = true;
          return release;
        };
        return yield* Effect.gen(function* () {
          const sessions = yield* SessionStore.SessionStore;
          const mobile = yield* Effect.serviceOption(MobileAccess.MobileAccess);
          const mobileDisabled =
            isMobileTransport(request.headers) && Option.isSome(mobile)
              ? mobile.value.awaitDisabled
              : Effect.never;
          const invalidated = Effect.raceFirst(
            sessions.awaitInvalidation(session.sessionId).pipe(
              Effect.catchTags({
                SessionCredentialVerificationError: (error) =>
                  failEnvironmentInternal("internal_error", error).pipe(Effect.ignore),
              }),
            ),
            mobileDisabled,
          );
          const devices = yield* DeviceService.DeviceService;
          const ready = yield* devices.currentReadiness(
            url.value.searchParams.get("hostId") ?? undefined,
          );
          if (!ready) {
            return HttpServerResponse.text("Device hub is not running", { status: 503 });
          }
          // Consume the auth ticket here; never forward it to the hub.
          const upstreamSearch = new URLSearchParams(url.value.search);
          upstreamSearch.delete("wsTicket");
          upstreamSearch.delete("hostId");
          const search = upstreamSearch.size > 0 ? `?${upstreamSearch.toString()}` : "";
          const screenshotDevice = upstreamSearch.get("device");
          if (
            screenshotDevice &&
            ["/vendor/serve-sim/api/screenshot", "/vendor/serve-emu/api/screenshot"].includes(
              hubPath,
            )
          ) {
            const { png } = yield* devices.screenshot({
              hostId: ready.hostId,
              deviceId: screenshotDevice,
            });
            return HttpServerResponse.uint8Array(png, {
              contentType: "image/png",
              headers: { "cache-control": "no-store, no-transform" },
            });
          }
          // Hosts with several upstreams (one per cloud session) route and authenticate requests themselves.
          const routed = ready.upstream
            ? yield* ready.upstream(hubPath, upstreamSearch)
            : undefined;
          if (routed === null) {
            return HttpServerResponse.text("Not Found", { status: 404 });
          }
          const upstreamUrl = routed?.url ?? `${ready.hub.origin}${hubPath}${search}`;
          if (upgrade) {
            return yield* Effect.raceFirst(
              proxyWebSocket(
                request,
                upstreamUrl.replace(/^http/, "ws"),
                routed?.protocols,
                routed?.headers,
              ),
              invalidated.pipe(Effect.as(HttpServerResponse.empty())),
            );
          }
          return yield* proxyHttp(
            request,
            upstreamUrl,
            invalidated,
            maxBodyBytes,
            transferRelease,
            routed?.headers,
          );
        }).pipe(Effect.ensuring(Effect.suspend(() => (transferred ? Effect.void : release))));
      });
      return HttpRouter.add("*", `${DeviceService.DEVICE_HUB_ROUTE_PREFIX}/*`, handler);
    }),
  );
};

export const layer = makeLayer();
