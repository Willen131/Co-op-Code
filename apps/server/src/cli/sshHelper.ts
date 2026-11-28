// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
// @effect-diagnostics globalDateInEffect:off

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { compareExactServiceVersions, isExactServiceVersion } from "../cloud/serviceProtocol.ts";

// macOS permits this bind over a wildcard listener, so also check loopback connectivity.

const decodeRunningServer = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Number, serverVersion: Schema.String })),
);

/** True when the runtime file names `pid` and a server version at or above `ownVersion`. */
export const keepsRunningServer = (runtimeJson: string, pid: number, ownVersion: string) =>
  Option.match(decodeRunningServer(runtimeJson), {
    onNone: () => false,
    onSome: (runtime) =>
      runtime.pid === pid &&
      isExactServiceVersion(runtime.serverVersion) &&
      compareExactServiceVersions(runtime.serverVersion, ownVersion) >= 0,
  });
