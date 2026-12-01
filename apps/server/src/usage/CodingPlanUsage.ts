import { IsoDateTime, type ServerProviderUsageWindow } from "@coop-code/contracts";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const Percentage = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }));
const OpenCodeMeter = Schema.Struct({
  status: Schema.Literals(["ok", "rate-limited"]),
  percent: Percentage,
  resetsAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
});
const decodeOpenCodeUsage = Schema.decodeUnknownResult(
  Schema.Struct({
    usage: Schema.Struct({ rolling: OpenCodeMeter, weekly: OpenCodeMeter, monthly: OpenCodeMeter }),
  }),
);
const openCodeWindows = [
  ["rolling", "session", 300],
  ["weekly", "weekly", 10_080],
  ["monthly", "monthly", undefined],
] as const;

export function parseOpenCodeGoUsage(value: unknown): readonly ServerProviderUsageWindow[] | null {
  const decoded = decodeOpenCodeUsage(value);
  if (Result.isFailure(decoded)) return null;
  return openCodeWindows.map(([id, kind, windowDurationMins]) => {
    const meter = decoded.success.usage[id];
    return {
      id,
      kind,
      label: "OpenCode Go",
      usedPercent: meter.status === "rate-limited" ? 100 : meter.percent,
      ...(meter.resetsAt ? { resetsAt: meter.resetsAt } : {}),
      ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
    };
  });
}

const GlmLimits = Schema.Struct({
  limits: Schema.Array(
    Schema.Struct({ type: Schema.String, percentage: Schema.optionalKey(Percentage) }),
  ),
});
const decodeGlmUsage = Schema.decodeUnknownResult(
  Schema.Union([GlmLimits, Schema.Struct({ data: GlmLimits })]),
);

export function parseGlmPlanUsage(value: unknown): readonly ServerProviderUsageWindow[] | null {
  const decoded = decodeGlmUsage(value);
  if (Result.isFailure(decoded)) return null;
  const { limits } = "data" in decoded.success ? decoded.success.data : decoded.success;
  const windows: ServerProviderUsageWindow[] = [];
  for (const limit of limits) {
    if (limit.type !== "TOKENS_LIMIT" && limit.type !== "TIME_LIMIT") continue;
    if (limit.percentage === undefined || windows.some(({ id }) => id === limit.type)) return null;
    const tokens = limit.type === "TOKENS_LIMIT";
    windows.push({
      id: limit.type,
      kind: tokens ? "session" : "monthly",
      label: tokens ? "GLM" : "MCP",
      usedPercent: limit.percentage,
      ...(tokens ? { windowDurationMins: 300 } : {}),
    });
  }
  return windows;
}
