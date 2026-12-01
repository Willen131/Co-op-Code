import {
  UsageTeamId,
  type ServerProviderUsageWindow,
  type UsageApiProviderId,
  type UsagePlanProviderId,
  type UsageSnapshot,
  type UsageSnapshotStatus,
} from "@coop-code/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { parseGlmPlanUsage, parseOpenCodeGoUsage } from "./CodingPlanUsage.ts";

export type UsageReading = Pick<UsageSnapshot, "status" | "amounts" | "accounts">;
export const emptyUsageSnapshotData = (status: UsageSnapshotStatus): UsageReading => ({
  status,
  amounts: [],
  accounts: [],
});

interface OfficialApiInput {
  readonly provider: UsageApiProviderId;
  readonly key: Redacted.Redacted<string>;
  readonly now: number;
  readonly teamId?: string | null;
}

interface OfficialPlanInput {
  readonly provider: UsagePlanProviderId;
  readonly key: Redacted.Redacted<string>;
  readonly now: number;
}

const DeepSeekBalance = Schema.Struct({
  balance_infos: Schema.Array(
    Schema.Struct({ currency: Schema.String, total_balance: Schema.String }),
  ),
});
const OpenRouterCredits = Schema.Struct({
  data: Schema.Struct({ total_credits: Schema.Finite, total_usage: Schema.Finite }),
});
const VercelCredits = Schema.Struct({ balance: Schema.String });
const AimlapiCredits = Schema.Struct({ balance: Schema.Finite });
const NovitaBalance = Schema.Struct({ cashBalance: Schema.String });
const OpenAICosts = Schema.Struct({
  has_more: Schema.Boolean,
  data: Schema.Array(
    Schema.Struct({
      results: Schema.Array(
        Schema.Struct({
          amount: Schema.Struct({ value: Schema.Finite, currency: Schema.String }),
        }),
      ),
    }),
  ),
});
const AnthropicCosts = Schema.Struct({
  has_more: Schema.Boolean,
  data: Schema.Array(
    Schema.Struct({
      cost: Schema.Struct({ amount: Schema.String, currency: Schema.Literal("USD") }),
    }),
  ),
});
const KimiBalance = Schema.Struct({
  code: Schema.Literal(0),
  status: Schema.Literal(true),
  data: Schema.Struct({ available_balance: Schema.Finite }),
});
const MiniMaxStatus = Schema.Struct({ status_code: Schema.Int });
const MiniMaxBalance = Schema.Struct({
  base_resp: Schema.optionalKey(MiniMaxStatus),
  available_amount: Schema.String,
});
const XaiCosts = Schema.Struct({
  limitReached: Schema.optionalKey(Schema.Boolean),
  timeSeries: Schema.Array(
    Schema.Struct({
      dataPoints: Schema.Array(Schema.Struct({ values: Schema.Tuple([Schema.Finite]) })),
    }),
  ),
});
const MiniMaxPlan = Schema.Struct({
  base_resp: Schema.optionalKey(MiniMaxStatus),
  model_remains: Schema.Array(
    Schema.Struct({
      model_name: Schema.String.check(Schema.isMaxLength(100)),
      start_time: Schema.optionalKey(Schema.Finite),
      end_time: Schema.optionalKey(Schema.Finite),
      current_interval_total_count: Schema.Finite,
      current_interval_usage_count: Schema.Finite,
      current_interval_remaining_percent: Schema.optional(Schema.NullOr(Schema.Finite)),
      current_interval_status: Schema.optionalKey(Schema.Int),
      weekly_end_time: Schema.optionalKey(Schema.Finite),
      current_weekly_total_count: Schema.optionalKey(Schema.Finite),
      current_weekly_usage_count: Schema.optionalKey(Schema.Finite),
      current_weekly_remaining_percent: Schema.optional(Schema.NullOr(Schema.Finite)),
      current_weekly_status: Schema.optionalKey(Schema.Int),
    }),
  ),
});

const decodeDeepSeekBalance = Schema.decodeUnknownResult(DeepSeekBalance);
const decodeOpenRouterCredits = Schema.decodeUnknownResult(OpenRouterCredits);
const decodeVercelCredits = Schema.decodeUnknownResult(VercelCredits);
const decodeAimlapiCredits = Schema.decodeUnknownResult(AimlapiCredits);
const decodeNovitaBalance = Schema.decodeUnknownResult(NovitaBalance);
const decodeOpenAICosts = Schema.decodeUnknownResult(OpenAICosts);
const decodeAnthropicCosts = Schema.decodeUnknownResult(AnthropicCosts);
const decodeKimiBalance = Schema.decodeUnknownResult(KimiBalance);
const decodeMiniMaxBalance = Schema.decodeUnknownResult(MiniMaxBalance);
const decodeMiniMaxPlan = Schema.decodeUnknownResult(MiniMaxPlan);
const decodeXaiCosts = Schema.decodeUnknownResult(XaiCosts);
const isTeamId = Schema.is(UsageTeamId);

const DAY = 86_400_000;
const utcStart = (now: number) => (Math.floor(now / DAY) - 6) * DAY;
const isoTime = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const xaiTime = (ms: number) => isoTime(ms).slice(0, 19).replace("T", " ");
const decimal = (value: string) =>
  /^[+-]?\d+(?:\.\d+)?$/u.test(value.trim()) ? Number(value) : Number.NaN;

function apiRequest({
  provider,
  key,
  now,
  teamId,
}: OfficialApiInput): HttpClientRequest.HttpClientRequest | null {
  const bearer = HttpClientRequest.bearerToken(key);
  switch (provider) {
    case "deepseek":
      return HttpClientRequest.get("https://api.deepseek.com/user/balance").pipe(bearer);
    case "openrouter":
      return HttpClientRequest.get("https://openrouter.ai/api/v1/credits").pipe(bearer);
    case "vercel-ai-gateway":
      return HttpClientRequest.get("https://ai-gateway.vercel.sh/v1/credits").pipe(
        HttpClientRequest.setHeaders({
          "ai-gateway-protocol-version": "0.0.1",
          "ai-gateway-auth-method": "api-key",
        }),
        bearer,
      );
    case "aimlapi":
      return HttpClientRequest.get("https://api.aimlapi.com/v1/billing/balance").pipe(bearer);
    case "novita":
      return HttpClientRequest.get("https://api.novita.ai/openapi/v1/billing/balance/detail").pipe(
        bearer,
      );
    case "openai":
      return HttpClientRequest.get("https://api.openai.com/v1/organization/costs").pipe(
        HttpClientRequest.setUrlParams({
          bucket_width: "1d",
          limit: "7",
          start_time: String(utcStart(now) / 1000),
        }),
        bearer,
      );
    case "anthropic":
      return HttpClientRequest.get(
        "https://api.anthropic.com/v1/organizations/analytics/cost",
      ).pipe(
        HttpClientRequest.setUrlParams({
          starting_at: isoTime(utcStart(now)),
          ending_at: isoTime(now),
          time_bucket_width: "1d",
          limit: "7",
        }),
        HttpClientRequest.setHeaders({
          "anthropic-version": "2026-10-21",
          "anthropic-beta": "analytics-usage-cost-2026-08-24",
          "x-api-key": Redacted.value(key),
        }),
      );
    case "kimi-cn":
      return HttpClientRequest.get("https://api.moonshot.cn/v1/users/me/balance").pipe(bearer);
    case "kimi-global":
      return HttpClientRequest.get("https://api.moonshot.ai/v1/users/me/balance").pipe(bearer);
    case "minimax-cn":
      return HttpClientRequest.get("https://api.minimaxi.com/account/query_balance").pipe(bearer);
    case "minimax-global":
      return HttpClientRequest.get("https://api.minimax.io/account/query_balance").pipe(bearer);
    case "xai":
      if (!isTeamId(teamId)) return null;
      return HttpClientRequest.post(
        "https://management-api.x.ai/v1/billing/teams/" + teamId + "/usage",
      ).pipe(
        bearer,
        HttpClientRequest.bodyJsonUnsafe({
          analyticsRequest: {
            timeRange: {
              startTime: xaiTime(utcStart(now)),
              endTime: xaiTime(now),
              timezone: "Etc/GMT",
            },
            timeUnit: "TIME_UNIT_DAY",
            values: [{ name: "usd", aggregation: "AGGREGATION_SUM" }],
            groupBy: [],
            filters: [],
          },
        }),
      );
  }
}

function normalizeAmounts(
  values: ReadonlyArray<readonly [string, number]>,
  kind: "balance" | "spend7d",
): UsageSnapshot["amounts"] | null {
  const byCurrency = new Map<string, number>();
  for (const [raw, value] of values) {
    const currency = raw.toUpperCase();
    const total = (byCurrency.get(currency) ?? 0) + value;
    if (!/^[A-Z]{3}$/u.test(currency) || !Number.isFinite(total)) return null;
    byCurrency.set(currency, total);
  }
  if (values.length === 0 && kind === "spend7d") return [{ currency: "USD", amount: 0, kind }];
  return [...byCurrency].map(([currency, amount]) => ({ currency, amount, kind }));
}

export function parseOfficialUsageAmounts(
  provider: UsageApiProviderId,
  value: unknown,
): UsageSnapshot["amounts"] | null {
  switch (provider) {
    case "deepseek": {
      const decoded = decodeDeepSeekBalance(value);
      if (Result.isFailure(decoded) || decoded.success.balance_infos.length === 0) return null;
      return normalizeAmounts(
        decoded.success.balance_infos.map(({ currency, total_balance }) => [
          currency,
          decimal(total_balance),
        ]),
        "balance",
      );
    }
    case "openrouter": {
      const decoded = decodeOpenRouterCredits(value);
      if (Result.isFailure(decoded)) return null;
      const { total_credits, total_usage } = decoded.success.data;
      return normalizeAmounts([["USD", total_credits - total_usage]], "balance");
    }
    case "vercel-ai-gateway": {
      const decoded = decodeVercelCredits(value);
      if (Result.isFailure(decoded)) return null;
      const amount = decimal(decoded.success.balance);
      return Number.isFinite(amount) ? [{ kind: "credits", amount }] : null;
    }
    case "aimlapi": {
      const decoded = decodeAimlapiCredits(value);
      return Result.isFailure(decoded)
        ? null
        : [{ kind: "credits", amount: decoded.success.balance }];
    }
    case "novita": {
      const decoded = decodeNovitaBalance(value);
      return Result.isFailure(decoded)
        ? null
        : normalizeAmounts([["USD", decimal(decoded.success.cashBalance) / 10_000]], "balance");
    }
    case "openai": {
      const decoded = decodeOpenAICosts(value);
      if (Result.isFailure(decoded) || decoded.success.has_more) return null;
      return normalizeAmounts(
        decoded.success.data.flatMap(({ results }) =>
          results.map(({ amount }) => [amount.currency, amount.value] as const),
        ),
        "spend7d",
      );
    }
    case "anthropic": {
      const decoded = decodeAnthropicCosts(value);
      if (Result.isFailure(decoded) || decoded.success.has_more) return null;
      return normalizeAmounts(
        decoded.success.data.map(({ cost }) => [cost.currency, decimal(cost.amount) / 100]),
        "spend7d",
      );
    }
    case "kimi-cn":
    case "kimi-global": {
      const decoded = decodeKimiBalance(value);
      return Result.isFailure(decoded)
        ? null
        : normalizeAmounts(
            [[provider === "kimi-cn" ? "CNY" : "USD", decoded.success.data.available_balance]],
            "balance",
          );
    }
    case "minimax-cn":
    case "minimax-global": {
      const decoded = decodeMiniMaxBalance(value);
      if (Result.isFailure(decoded) || (decoded.success.base_resp?.status_code ?? 0) !== 0)
        return null;
      return normalizeAmounts(
        [[provider === "minimax-cn" ? "CNY" : "USD", decimal(decoded.success.available_amount)]],
        "balance",
      );
    }
    case "xai": {
      const decoded = decodeXaiCosts(value);
      return Result.isFailure(decoded) || decoded.success.limitReached
        ? null
        : normalizeAmounts(
            decoded.success.timeSeries.flatMap(({ dataPoints }) =>
              dataPoints.map(({ values }) => ["USD", values[0]] as const),
            ),
            "spend7d",
          );
    }
  }
}

export function parseMiniMaxPlanWindows(
  value: unknown,
): ReadonlyArray<ServerProviderUsageWindow> | null {
  const decoded = decodeMiniMaxPlan(value);
  if (Result.isFailure(decoded) || (decoded.success.base_resp?.status_code ?? 0) !== 0) return null;
  const windows = new Map<string, ServerProviderUsageWindow>();
  for (const item of decoded.success.model_remains) {
    const model = item.model_name.trim();
    if (!model) continue;
    const duration =
      item.start_time !== undefined && item.end_time !== undefined
        ? Math.floor((item.end_time - item.start_time) / 60_000)
        : undefined;
    for (const [kind, total, count, remaining, reset, status] of [
      [
        "session",
        item.current_interval_total_count,
        item.current_interval_usage_count,
        item.current_interval_remaining_percent,
        item.end_time,
        item.current_interval_status,
      ],
      [
        "weekly",
        item.current_weekly_total_count,
        item.current_weekly_usage_count,
        item.current_weekly_remaining_percent,
        item.weekly_end_time,
        item.current_weekly_status,
      ],
    ] as const) {
      if (status === 3 || total === undefined || total <= 0) continue;
      // Older MiniMax responses used the usage-count field for the remaining count.
      const fromCount =
        count !== undefined && count >= 0 && count <= total ? (count / total) * 100 : null;
      const value = status === 2 ? 0 : (remaining ?? fromCount);
      if (value === null || value < 0 || value > 100) continue;
      const id = model + "-" + kind;
      const end = reset !== undefined && reset > 0 ? DateTime.make(reset) : Option.none();
      const minutes = kind === "weekly" ? 10_080 : duration;
      windows.set(id, {
        id,
        kind,
        label: model,
        usedPercent: 100 - value,
        ...(Option.isSome(end) ? { resetsAt: DateTime.formatIso(end.value) } : {}),
        ...(minutes !== undefined && Number.isSafeInteger(minutes) && minutes > 0
          ? { windowDurationMins: minutes }
          : {}),
      });
    }
  }
  return [...windows.values()];
}

const quotaSources = {
  "minimax-plan-cn": {
    url: "https://www.minimaxi.com/v1/token_plan/remains",
    label: "MiniMax",
    parse: parseMiniMaxPlanWindows,
    rawAuthorization: false,
  },
  "minimax-plan-global": {
    url: "https://www.minimax.io/v1/token_plan/remains",
    label: "MiniMax",
    parse: parseMiniMaxPlanWindows,
    rawAuthorization: false,
  },
  "opencode-go": {
    url: "https://opencode.ai/inference/go/v1/usage",
    label: "OpenCode Go",
    parse: parseOpenCodeGoUsage,
    rawAuthorization: false,
  },
  "glm-plan-cn": {
    url: "https://open.bigmodel.cn/api/monitor/usage/quota/limit",
    label: "GLM",
    parse: parseGlmPlanUsage,
    rawAuthorization: true,
  },
  "glm-plan-global": {
    url: "https://api.z.ai/api/monitor/usage/quota/limit",
    label: "GLM",
    parse: parseGlmPlanUsage,
    rawAuthorization: true,
  },
} satisfies Record<
  UsagePlanProviderId,
  {
    url: string;
    label: string;
    parse: (value: unknown) => readonly ServerProviderUsageWindow[] | null;
    rawAuthorization: boolean;
  }
>;

export function makeOfficialUsageProvider(http: HttpClient.HttpClient) {
  const requestJson = Effect.fnUntraced(
    function* (
      request: HttpClientRequest.HttpClientRequest,
      parse: (value: unknown) => UsageReading,
    ) {
      const response = yield* http.execute(request);
      if (response.status === 401 || response.status === 403)
        return emptyUsageSnapshotData("invalidCredentials");
      if (response.status === 429) return emptyUsageSnapshotData("rateLimited");
      if (response.status < 200 || response.status >= 300)
        return emptyUsageSnapshotData("unavailable");
      const value = yield* response.json.pipe(Effect.orElseSucceed(() => null));
      return parse(value);
    },
    Effect.scoped,
    Effect.timeout("12 seconds"),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error", credentials: "omit" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.withTracerEnabled(false),
    Effect.orElseSucceed(() => emptyUsageSnapshotData("unavailable")),
  );
  return {
    read: (input: OfficialApiInput) => {
      const request = apiRequest(input);
      if (!request) return Effect.succeed(emptyUsageSnapshotData("missingTeam"));
      return requestJson(request, (value) => {
        const amounts = parseOfficialUsageAmounts(input.provider, value);
        return amounts === null
          ? emptyUsageSnapshotData("invalidResponse")
          : { status: "ok", amounts, accounts: [] };
      });
    },
    readPlan: ({ provider, key, now }: OfficialPlanInput) => {
      const { url, label, parse, rawAuthorization } = quotaSources[provider];
      return requestJson(
        HttpClientRequest.get(url).pipe(
          rawAuthorization
            ? HttpClientRequest.setHeader("Authorization", Redacted.value(key))
            : HttpClientRequest.bearerToken(key),
        ),
        (value) => {
          const windows = parse(value);
          if (windows === null) return emptyUsageSnapshotData("invalidResponse");
          if (windows.length === 0) return emptyUsageSnapshotData("noLimits");
          return {
            status: "ok",
            amounts: [],
            accounts: [{ id: provider, label, checkedAt: isoTime(now), windows, status: "ok" }],
          };
        },
      );
    },
  };
}
