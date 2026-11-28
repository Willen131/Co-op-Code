import { EnvironmentHttpApi } from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

export const layer = HttpApiBuilder.group(EnvironmentHttpApi, "webhooks", (handlers) => {
  const handler = Effect.fn("WebhookRoute.disabled")(() =>
    Effect.succeed(HttpServerResponse.empty({ status: 404 })),
  );
  return handlers
    .handleRaw("webhookPost", handler)
    .handleRaw("webhookPut", handler)
    .handleRaw("webhookPatch", handler)
    .handleRaw("webhookGet", handler);
});
