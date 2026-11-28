import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { layer, OtlpEndpointCheck } from "./OtlpEndpointCheck.ts";

it.effect("leaves collector URLs untouched for every signal", () =>
  Effect.gen(function* () {
    const service = yield* OtlpEndpointCheck;
    for (const signal of ["logs", "metrics", "traces"] as const) {
      assert.equal(
        (yield* service.check({ signal, url: "https://collector.invalid" }))._tag,
        "Unreachable",
      );
    }
  }).pipe(Effect.provide(layer)),
);
