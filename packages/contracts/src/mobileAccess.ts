import * as Schema from "effect/Schema";
import { AuthSessionId } from "./baseSchemas.ts";

export const MOBILE_ACCESS_CONTROL_PATH = "/api/desktop/mobile-access";
export const MOBILE_ACCESS_SUBJECT = "mobile-access";

export const MOBILE_ACCESS_ORIGIN_PATTERN = /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/u;

export const MobileAccessCommand = Schema.Union([
  Schema.Struct({
    action: Schema.Literals([
      "status",
      "detect",
      "enable",
      "disable",
      "pair",
      "revokeAll",
      "shutdown",
    ]),
  }),
  Schema.Struct({ action: Schema.Literal("autoClose"), enabled: Schema.Boolean }),
  Schema.Struct({ action: Schema.Literal("revoke"), sessionId: AuthSessionId }),
]);
export type MobileAccessCommand = typeof MobileAccessCommand.Type;

export const MobileAccessState = Schema.Struct({
  enabled: Schema.Boolean,
  autoClose: Schema.Boolean,
  origin: Schema.NullOr(Schema.String),
  status: Schema.Literals([
    "unchecked",
    "unsupported",
    "notInstalled",
    "offline",
    "magicDns",
    "https",
    "identity",
    "available",
    "portInUse",
    "publicPort",
    "checkFailed",
  ]),
  mapped: Schema.Boolean,
  problem: Schema.optionalKey(Schema.Literals(["serveFailed", "cleanupFailed", "requestFailed"])),
  devices: Schema.Array(
    Schema.Struct({
      sessionId: AuthSessionId,
      name: Schema.String,
      issuedAt: Schema.Number,
      lastActiveAt: Schema.NullOr(Schema.Number),
      connected: Schema.Boolean,
    }),
  ),
  pairing: Schema.optionalKey(Schema.Struct({ url: Schema.String, expiresAt: Schema.Number })),
});
export type MobileAccessState = typeof MobileAccessState.Type;
