import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as ScheduledTasks from "./ScheduledTaskService.ts";
import { EnvironmentHttpApi, ScheduledTaskWebhookDeliveryId } from "@coop-code/contracts";
import * as WebhookRoute from "./webhookRoute.ts";

class WebhookTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.webhooks) {}

const post = (
  path: string,
  body: string | Uint8Array<ArrayBuffer>,
  headers: Record<string, string> = {},
) => new Request(`http://env.local${path}`, { method: "POST", body, headers });

it("dispatches a local request with the original bytes and a token-free path", async () => {
  const { handler, dispose } = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(WebhookTestApi).pipe(
      Layer.provide(WebhookRoute.layer),
      Layer.provide(
        Layer.succeed(ScheduledTasks.ScheduledTaskService, {
          triggerWebhook: (input: ScheduledTasks.WebhookTriggerRequest) => {
            expect(input.path).toBe("/api/hooks/id");
            expect(input.token).toBe("token");
            expect(Array.from(input.body)).toEqual([0xc3, 0xa9]);
            return Effect.succeed({
              _tag: "accepted",
              deliveryId: ScheduledTaskWebhookDeliveryId.make("delivery:1"),
              outcome: "accepted",
            });
          },
        } as unknown as ScheduledTasks.ScheduledTaskService["Service"]),
      ),
      Layer.provide(HttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provide(NodeServices.layer),
    ),
    {
      disableLogger: true,
      middleware: (app) =>
        Effect.updateService(app, HttpServerRequest.HttpServerRequest, (request) =>
          request.modify({ peerAddress: Option.some("127.0.0.1") }),
        ),
    },
  );
  try {
    expect((await handler(post("/api/hooks/id/token", "payload"))).status).toBe(404);
    const response = await handler(post("/api/hooks/id/token", "é", { host: "127.0.0.1" }));
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ deliveryId: "delivery:1" });
    expect(
      (
        await handler(
          post("/api/hooks/id/token", new Uint8Array(1024 * 1024 + 1), {
            host: "127.0.0.1",
          }),
        )
      ).status,
    ).toBe(413);
  } finally {
    await dispose();
  }
});
