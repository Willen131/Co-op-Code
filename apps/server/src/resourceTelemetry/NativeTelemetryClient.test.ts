import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { NativeTelemetryClient, layer } from "./NativeTelemetryClient.ts";

it.effect("never starts a monitor or supplies a process table", () =>
  Effect.gen(function* () {
    const monitor = yield* NativeTelemetryClient;
    assert.equal((yield* monitor.health).status, "unavailable");
    assert.isFalse(yield* monitor.retry);
    assert.equal((yield* Effect.flip(monitor.processTable))._tag, "NativeTelemetryUnavailable");
  }).pipe(Effect.provide(layer)),
);
