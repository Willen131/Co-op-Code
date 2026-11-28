import type { OtlpEndpointCheckInput, OtlpEndpointCheckResult } from "@coop-code/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class OtlpEndpointCheck extends Context.Service<
  OtlpEndpointCheck,
  {
    readonly check: (input: OtlpEndpointCheckInput) => Effect.Effect<OtlpEndpointCheckResult>;
  }
>()("@coop-code/server/observability/OtlpEndpointCheck") {}

export const layer = Layer.succeed(OtlpEndpointCheck, {
  check: Effect.fn("OtlpEndpointCheck.disabled")(() =>
    Effect.succeed({ _tag: "Unreachable" as const, timedOut: false }),
  ),
});
