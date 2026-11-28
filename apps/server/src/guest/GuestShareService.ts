import {
  GuestShareCreateError,
  type GuestShareCreateInput,
  type GuestShareCreateResult,
} from "@coop-code/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class GuestShareService extends Context.Service<
  GuestShareService,
  {
    readonly create: (
      input: GuestShareCreateInput,
    ) => Effect.Effect<GuestShareCreateResult, GuestShareCreateError>;
  }
>()("@coop-code/server/guest/GuestShareService") {}

export const layer = Layer.succeed(
  GuestShareService,
  GuestShareService.of({
    create: Effect.fn("GuestShareService.create")(() =>
      Effect.fail(new GuestShareCreateError({ reason: "disabled" })),
    ),
  }),
);
