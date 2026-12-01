import { MobileAccessCommand, MobileAccessState } from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as MobileAccessControl from "../../backend/MobileAccessControl.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as IpcChannels from "../channels.ts";

export const manageMobileAccess = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.MANAGE_MOBILE_ACCESS_CHANNEL,
  payload: MobileAccessCommand,
  result: MobileAccessState,
  handler: Effect.fn("desktop.ipc.manageMobileAccess")(function* (input) {
    const pool = yield* DesktopBackendPool.DesktopBackendPool;
    const primary = yield* pool.primary;
    const config = yield* primary.currentConfig;
    if (Option.isNone(config)) return MobileAccessControl.unsupported;
    return yield* MobileAccessControl.command(config.value, input).pipe(
      Effect.timeout("35 seconds"),
    );
  }),
});
