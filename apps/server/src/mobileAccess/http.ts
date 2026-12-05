import {
  MOBILE_ACCESS_CONTROL_PATH,
  MOBILE_DELEGATION_PATH,
  MOBILE_FILES_PATH,
  MobileFileRequest,
  apiDelegationTargets,
  textGeneratorForSelection,
  MOBILE_ACCESS_SUBJECT,
  MobileAccessCommand,
} from "@coop-code/contracts";
import { desktopMobileAccessToken } from "@coop-code/shared/desktopBootstrapToken";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { requestUrl } from "../requestUrl.ts";
import * as MobileAccess from "./MobileAccess.ts";
import * as ServerSettings from "../serverSettings.ts";
import { fileHeaderMimeType } from "../workspace/fileHeaderMimeType.ts";
import { browseSharedFiles } from "./sharedFiles.ts";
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

const MAX_MOBILE_JSON_BODY_BYTES = 64 * 1024;
const MAX_CONCURRENT_SHARED_FILE_READS = 6;

const decodeMobileAccessCommand = Schema.decodeUnknownEffect(MobileAccessCommand);
const decodeDelegationToggleBody = Schema.decodeUnknownEffect(
  Schema.Struct({ enabled: Schema.Boolean }),
  { onExcessProperty: "error" },
);
const decodeMobileFileRequest = Schema.decodeUnknownEffect(MobileFileRequest);

const decodeMobileJsonBody = <A, E, R>(
  request: HttpServerRequest.HttpServerRequest,
  decode: (input: unknown) => Effect.Effect<A, E, R>,
) =>
  request.json.pipe(
    Effect.provideService(
      HttpServerRequest.MaxBodySize,
      ByteSize.bytes(MAX_MOBILE_JSON_BODY_BYTES),
    ),
    Effect.flatMap(decode),
    Effect.option,
  );

const PhoneGrant = Context.Service<true>("@coop-code/server/mobileAccess/PhoneGrant");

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
          return yield* handle.pipe(Effect.provideService(PhoneGrant, true));
        }).pipe(Effect.provideService(MobileAccess.MobileAccess, mobile)),
      { global: true },
    );
  }),
);

const textEncoder = new TextEncoder();
const utf8 = (text: string) => textEncoder.encode(text);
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
    const input = yield* decodeMobileJsonBody(request, decodeMobileAccessCommand);
    if (Option.isNone(input)) return HttpServerResponse.empty({ status: 400 });
    const mobile = yield* Effect.serviceOption(MobileAccess.MobileAccess);
    if (Option.isNone(mobile)) return HttpServerResponse.empty({ status: 503 });
    return HttpServerResponse.jsonUnsafe(yield* mobile.value.command(input.value), {
      headers: { "cache-control": "no-store" },
    });
  }),
);

const toggleDelegation = HttpRouter.add(
  "POST",
  MOBILE_DELEGATION_PATH,
  Effect.gen(function* () {
    if (Option.isNone(yield* Effect.serviceOption(PhoneGrant)))
      return HttpServerResponse.empty({ status: 403 });
    const settings = yield* ServerSettings.ServerSettingsService;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const headers = { "cache-control": "no-store" };
    const body = yield* decodeMobileJsonBody(request, decodeDelegationToggleBody);
    if (Option.isNone(body)) return HttpServerResponse.empty({ status: 400 });
    return yield* Effect.gen(function* () {
      const current = yield* settings.getSettings;
      if (
        body.value.enabled &&
        (settings.managedPolicy?.limits?.providers?.allowedDrivers !== undefined ||
          !apiDelegationTargets(current.apiDelegation).profiles.some(
            (p) => textGeneratorForSelection(current, p.instanceId)?.enabled,
          ))
      )
        return HttpServerResponse.empty({ status: 409 });
      yield* settings.updateSettings({ apiDelegation: { enabled: body.value.enabled } });
      return HttpServerResponse.empty({ status: 204, headers });
    }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 400 })));
  }),
);
const browse = Layer.unwrap(
  Effect.gen(function* () {
    const readPermits = yield* Semaphore.make(MAX_CONCURRENT_SHARED_FILE_READS);
    return HttpRouter.add(
      "POST",
      MOBILE_FILES_PATH,
      Effect.gen(function* () {
        if (Option.isNone(yield* Effect.serviceOption(PhoneGrant)))
          return HttpServerResponse.empty({ status: 403 });
        const request = yield* HttpServerRequest.HttpServerRequest;
        const mobile = yield* Effect.serviceOption(MobileAccess.MobileAccess);
        if (Option.isNone(mobile)) return HttpServerResponse.empty({ status: 403 });
        const config = yield* ServerConfig.ServerConfig;
        const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
        const body = yield* decodeMobileJsonBody(request, decodeMobileFileRequest);
        if (Option.isNone(body)) return HttpServerResponse.empty({ status: 400 });
        const result = yield* readPermits
          .withPermits(1)(
            browseSharedFiles(yield* mobile.value.fileAccess, body.value, config.stateDir),
          )
          .pipe(Effect.option);
        if (Option.isNone(result)) return HttpServerResponse.empty({ status: 404 });
        if (result.value.location)
          return HttpServerResponse.jsonUnsafe(result.value.location, { headers });
        if (result.value.size !== undefined)
          return HttpServerResponse.jsonUnsafe(
            { size: result.value.size, revision: result.value.revision },
            { headers },
          );
        const mime = result.value.bytes && fileHeaderMimeType(result.value.bytes.subarray(0, 16));
        return result.value.bytes
          ? HttpServerResponse.uint8Array(result.value.bytes, {
              headers,
              contentType: mime?.startsWith("image/") ? mime : "application/octet-stream",
            })
          : HttpServerResponse.jsonUnsafe({ entries: result.value.entries }, { headers });
      }),
    );
  }),
);
export const layer = Layer.mergeAll(control, toggleDelegation, browse).pipe(Layer.provide(gate));
