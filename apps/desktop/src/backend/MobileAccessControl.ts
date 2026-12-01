import {
  MOBILE_ACCESS_CONTROL_PATH,
  MobileAccessCommand,
  MobileAccessState,
} from "@coop-code/contracts";
import { desktopMobileAccessToken } from "@coop-code/shared/desktopBootstrapToken";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import type { DesktopBackendStartConfig } from "./DesktopBackendManager.ts";

class MobileAccessControlError extends Schema.TaggedError<MobileAccessControlError>()(
  "MobileAccessControlError",
  {},
) {}

export const unsupported: MobileAccessState = {
  enabled: false,
  autoClose: true,
  origin: null,
  status: "unsupported",
  mapped: false,
  devices: [],
};

const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(MobileAccessCommand));

export const command = Effect.fn("desktop.mobileAccess.command")(function* (
  config: DesktopBackendStartConfig,
  input: MobileAccessCommand,
) {
  const secret = config.bootstrap.desktopBootstrapSecret;
  if (!secret || config.bootstrap.desktopMobileAccess !== true) return unsupported;
  const token = yield* desktopMobileAccessToken(secret).pipe(Effect.provide(NodeCrypto.layerMac));
  const body = yield* encodeCommand(input);
  const url = `http://127.0.0.1:${config.bootstrap.port}${MOBILE_ACCESS_CONTROL_PATH}`;
  return yield* HttpClient.execute(
    HttpClientRequest.post(url).pipe(
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.bodyText(body, "application/json"),
    ),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(MobileAccessState)),
    Effect.provide(NodeHttpClient.layerUndici),
    Effect.mapError(() => new MobileAccessControlError()),
  );
});
