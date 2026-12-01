// @effect-diagnostics-next-line nodeBuiltinImport:off - observe and close the socket if the server unexpectedly upgrades.
import * as NodeHttp from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@coop-code/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServer } from "effect/http";

import { ServerSettingsService } from "../serverSettings.ts";
import * as PreviewTunnel from "./PreviewTunnel.ts";

it.live("returns 404 for preview tunnel upgrades on the offline server", () =>
  Effect.gen(function* () {
    const services = yield* Layer.build(
      HttpRouter.serve(PreviewTunnel.routeLayer, { disableListenLog: true }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
      ),
    );
    const origin = HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address);
    const response = yield* Effect.promise(
      (signal) =>
        new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
          const request = NodeHttp.get(new URL("/api/preview/tunnel?port=3000", origin), {
            signal,
            agent: false,
            headers: {
              connection: "Upgrade",
              upgrade: "websocket",
              "sec-websocket-version": "13",
              "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            },
          });
          request.once("response", (message) => resolve(message.resume()));
          request.once("error", reject);
          request.once("upgrade", (_response, socket) => {
            socket.destroy();
            reject(new Error("The offline server accepted a tunnel upgrade"));
          });
        }),
    );
    expect(response.statusCode).toBe(404);
    expect(response.headers[PreviewTunnel.PREVIEW_TUNNEL_DISABLED_HEADER]).toBeUndefined();
    expect(response.headers[PreviewTunnel.PREVIEW_TUNNEL_PORT_REFUSED_HEADER]).toBeUndefined();
  }).pipe(Effect.scoped),
);

it.effect("refuses a connection even when preview tunnelling is enabled in settings", () =>
  Effect.gen(function* () {
    const tunnel = yield* PreviewTunnel.PreviewTunnel;
    const error = yield* tunnel.connect({ port: 3000, servedPort: 3001 }).pipe(Effect.flip);
    expect(error._tag).toBe("PreviewTunnelDisabledError");
  }).pipe(
    Effect.provide(
      PreviewTunnel.layer.pipe(
        Layer.provide(
          Layer.mock(ServerSettingsService, {
            managedPolicy: undefined,
            getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, enablePreviewTunnel: true }),
          }),
        ),
      ),
    ),
  ),
);
