import { ThreadId } from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import { GuestShareService, layer } from "./GuestShareService.ts";
it.effect("refuses to create guest links in the offline server", () =>
  Effect.gen(function* () {
    const service = yield* GuestShareService;
    expect(
      (yield* service.create({ threadId: ThreadId.make("private") }).pipe(Effect.flip)).reason,
    ).toBe("disabled");
  }).pipe(Effect.provide(layer)),
);
