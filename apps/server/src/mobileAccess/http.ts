import {
  MOBILE_ACCESS_CONTROL_PATH,
  MOBILE_ACCESS_SUBJECT,
  MobileAccessCommand,
} from "@coop-code/contracts";
import { desktopMobileAccessToken } from "@coop-code/shared/desktopBootstrapToken";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { requestUrl } from "../requestUrl.ts";
import * as MobileAccess from "./MobileAccess.ts";
import { classifyMobileRequest } from "./request.ts";

function isBrowserBootstrap(path: string, method: string) {
  if (method === "POST") return path === "/api/auth/browser-session";
  if (method !== "GET" && method !== "HEAD") return false;
  return (
    path === "/" ||
    path === "/pair" ||
    path === "/api/auth/session" ||
    path === "/.well-known/coop/environment" ||
    path.startsWith("/assets/") ||
    /^\/(?:favicon[^/]*|apple-touch-icon[^/]*|manifest\.webmanifest|sw\.js)$/u.test(path)
  );
}

const gate = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const mobile = yield* MobileAccess.MobileAccess;
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    return HttpRouter.middleware(
      (handle) =>
        Effect.gen(function* () {
          if (config.mode !== "desktop" || config.desktopMobileAccess !== true)
            return yield* handle;
          const request = yield* HttpServerRequest.HttpServerRequest;
          const kind = classifyMobileRequest({
            headers: request.headers,
            peer: Option.getOrUndefined(request.remoteAddress),
            method: request.method,
            mapping: yield* mobile.mapping,
          });
          if (kind === "local") return yield* handle;
          if (kind === "denied") return HttpServerResponse.empty({ status: 403 });
          const path = Option.getOrUndefined(requestUrl(request))?.pathname ?? "";
          if (path === MOBILE_ACCESS_CONTROL_PATH || path === "/mcp" || path.startsWith("/oauth/"))
            return HttpServerResponse.empty({ status: 403 });
          if (isBrowserBootstrap(path, request.method)) return yield* handle;
          const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
          if (Option.isNone(session) || session.value.subject !== MOBILE_ACCESS_SUBJECT) {
            return HttpServerResponse.empty({ status: 401 });
          }
          return yield* handle;
        }).pipe(Effect.provideService(MobileAccess.MobileAccess, mobile)),
      { global: true },
    );
  }),
);

const utf8 = (text: string) => new TextEncoder().encode(text);
const control = HttpRouter.add(
  "POST",
  MOBILE_ACCESS_CONTROL_PATH,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const secret = config.desktopMobileAccess ? config.desktopBootstrapSecret : undefined;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const token = /^Bearer ([a-f0-9]{64})$/u.exec(request.headers.authorization ?? "")?.[1];
    if (
      !secret ||
      !token ||
      classifyMobileRequest({
        headers: request.headers,
        peer: Option.getOrUndefined(request.remoteAddress),
        method: request.method,
        mapping: null,
      }) !== "local" ||
      !Mac.timingSafeEqual(utf8(token), utf8(yield* desktopMobileAccessToken(secret)))
    ) {
      return HttpServerResponse.empty({ status: 401 });
    }
    const input = yield* request.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(MobileAccessCommand)),
      Effect.option,
    );
    if (Option.isNone(input)) return HttpServerResponse.empty({ status: 400 });
    const mobile = yield* Effect.serviceOption(MobileAccess.MobileAccess);
    if (Option.isNone(mobile)) return HttpServerResponse.empty({ status: 503 });
    return HttpServerResponse.jsonUnsafe(yield* mobile.value.command(input.value), {
      headers: { "cache-control": "no-store" },
    });
  }),
);

export const layer = control.pipe(Layer.provide(gate));
