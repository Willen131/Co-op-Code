import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as UsageLimitSources from "./UsageLimitSources.ts";

it.effect("keeps account quota sources empty without accessing settings or the network", () =>
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    expect(yield* sources.current).toEqual([]);
    expect(Array.from(yield* Stream.runCollect(sources.streamChanges))).toEqual([[]]);
  }),
);
