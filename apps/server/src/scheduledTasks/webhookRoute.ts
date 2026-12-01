import { EnvironmentHttpApi } from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { classifyMobileRequest } from "../mobileAccess/request.ts";
import * as ScheduledTasks from "./ScheduledTaskService.ts";

const MAX_BODY_BYTES = 1024 * 1024;

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "webhooks",
  Effect.fnUntraced(function* (handlers) {
    const service = yield* ScheduledTasks.ScheduledTaskService;
    const handler = Effect.fn("WebhookRoute.receive")(function* ({
      params,
      request,
    }: {
      params: { hookId: string; token: string };
      request: HttpServerRequest.HttpServerRequest;
    }) {
      if (
        classifyMobileRequest({
          headers: request.headers,
          peer: Option.getOrUndefined(request.peerAddress),
          method: request.method,
          mapping: null,
        }) !== "local"
      )
        return HttpServerResponse.empty({ status: 404 });
      if (Number(request.headers["content-length"]) > MAX_BODY_BYTES)
        return HttpServerResponse.empty({ status: 413 });
      const chunks: Uint8Array[] = [];
      let size = 0;
      const read = yield* request.stream.pipe(
        Stream.runForEach((chunk) => {
          size += chunk.length;
          if (size > MAX_BODY_BYTES) return Effect.fail("too-large" as const);
          chunks.push(chunk);
          return Effect.void;
        }),
        Effect.result,
      );
      if (Result.isFailure(read))
        return HttpServerResponse.empty({ status: read.failure === "too-large" ? 413 : 400 });
      const body = Buffer.concat(chunks, size);
      const result = yield* service
        .triggerWebhook({
          ...params,
          body,
          bodyText: body.toString("utf8"),
          headers: request.headers,
          method: request.method,
          path: `/api/hooks/${encodeURIComponent(params.hookId)}`,
          query: new URL(request.url, "http://localhost").search.slice(1),
        })
        .pipe(
          Effect.tapError((cause) => Effect.logError("Webhook delivery failed", { cause })),
          Effect.result,
        );
      if (Result.isFailure(result)) return HttpServerResponse.empty({ status: 500 });
      const outcome = result.success;
      if (outcome._tag === "accepted")
        return HttpServerResponse.jsonUnsafe({ deliveryId: outcome.deliveryId }, { status: 202 });
      const statuses = {
        not_found: 404,
        rejected_signature: 403,
        disabled: 409,
        blocked_by_policy: 403,
        rate_limited: 429,
        expired: 410,
      } as const;
      return HttpServerResponse.empty({ status: statuses[outcome._tag] });
    });
    return handlers
      .handleRaw("webhookPost", handler)
      .handleRaw("webhookPut", handler)
      .handleRaw("webhookPatch", handler)
      .handleRaw("webhookGet", handler);
  }),
);
