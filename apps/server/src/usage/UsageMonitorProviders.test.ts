import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { FetchHttpClient, HttpClient } from "effect/http";
import {
  makeOfficialUsageProvider,
  parseMiniMaxPlanWindows,
  parseOfficialUsageAmounts,
} from "./OfficialUsageAdapters.ts";

it("keeps each balance currency and totals official billed costs by currency", () => {
  assert.deepEqual(
    parseOfficialUsageAmounts("deepseek", {
      balance_infos: [
        { currency: "CNY", total_balance: "10.42" },
        { currency: "USD", total_balance: "1.55" },
      ],
    }),
    [
      { currency: "CNY", amount: 10.42, kind: "balance" },
      { currency: "USD", amount: 1.55, kind: "balance" },
    ],
  );
  assert.deepEqual(
    parseOfficialUsageAmounts("openrouter", {
      data: { total_usage: 3.25, total_credits: 10 },
    }),
    [{ currency: "USD", amount: 6.75, kind: "balance" }],
  );
  const page = {
    has_more: false,
    data: [
      {
        results: [
          { amount: { value: 12, currency: "usd" } },
          { amount: { value: 0.25, currency: "usd" } },
        ],
      },
      { results: [] },
    ],
  };
  assert.deepEqual(parseOfficialUsageAmounts("openai", page), [
    { currency: "USD", amount: 12.25, kind: "spend7d" },
  ]);
  assert.isNull(parseOfficialUsageAmounts("openai", { ...page, has_more: true }));
  const anthropic = { has_more: false, data: [{ cost: { currency: "USD", amount: "125.5" } }] };
  assert.deepEqual(parseOfficialUsageAmounts("anthropic", anthropic), [
    { currency: "USD", amount: 1.255, kind: "spend7d" },
  ]);
  assert.isNull(parseOfficialUsageAmounts("anthropic", { ...anthropic, has_more: true }));
  const kimi = { code: 0, status: true, data: { available_balance: 18.5 } };
  for (const [region, currency] of [
    ["kimi-cn", "CNY"],
    ["kimi-global", "USD"],
  ] as const) {
    assert.deepEqual(parseOfficialUsageAmounts(region, kimi), [
      { currency, amount: 18.5, kind: "balance" },
    ]);
  }
  const miniMax = { base_resp: { status_code: 0 }, available_amount: "42.60" };
  assert.deepEqual(parseOfficialUsageAmounts("minimax-cn", miniMax), [
    { currency: "CNY", amount: 42.6, kind: "balance" },
  ]);
  assert.isNull(
    parseOfficialUsageAmounts("minimax-global", { ...miniMax, base_resp: { status_code: 1 } }),
  );
  const xai = { timeSeries: [{ dataPoints: [{ values: [0.75] }, { values: [2] }] }] };
  assert.deepEqual(parseOfficialUsageAmounts("xai", xai), [
    { currency: "USD", amount: 2.75, kind: "spend7d" },
  ]);
  assert.isNull(parseOfficialUsageAmounts("xai", { ...xai, limitReached: true }));
  assert.isNull(
    parseOfficialUsageAmounts("deepseek", {
      balance_infos: [{ currency: "USD", total_balance: "" }],
    }),
  );
});

const miniMaxPlan = {
  model_remains: [
    {
      model_name: "MiniMax test model",
      start_time: Date.parse("2026-11-03T00:00:00.000Z"),
      end_time: Date.parse("2026-11-03T05:00:00.000Z"),
      current_interval_total_count: 400,
      current_interval_usage_count: 100,
      current_weekly_total_count: 2000,
      current_weekly_usage_count: 1750,
      current_weekly_remaining_percent: 12.5,
      weekly_end_time: Date.parse("2026-11-09T00:00:00.000Z"),
    },
  ],
};

it("keeps MiniMax interval and weekly quotas distinct and skips unlimited buckets", () => {
  assert.deepEqual(parseMiniMaxPlanWindows(miniMaxPlan), [
    {
      id: "MiniMax test model-session",
      kind: "session",
      label: "MiniMax test model",
      usedPercent: 75,
      resetsAt: "2026-11-03T05:00:00.000Z",
      windowDurationMins: 300,
    },
    {
      id: "MiniMax test model-weekly",
      kind: "weekly",
      label: "MiniMax test model",
      usedPercent: 87.5,
      resetsAt: "2026-11-09T00:00:00.000Z",
      windowDurationMins: 10_080,
    },
  ]);
  assert.deepEqual(
    parseMiniMaxPlanWindows({
      model_remains: [
        {
          ...miniMaxPlan.model_remains[0],
          current_interval_status: 3,
          current_weekly_status: 3,
        },
      ],
    }),
    [],
  );
});

it.effect("uses separate official API and plan endpoints with the expected billing fields", () => {
  const requests: Array<{ url: URL; init: RequestInit | undefined }> = [];
  return Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const official = makeOfficialUsageProvider(http);
    const key = Redacted.make("example-test-key");
    const now = Date.parse("2026-11-03T04:00:00.000Z");
    const wrongTeam = yield* official.read({ provider: "xai", key, now, teamId: "test/../bad" });
    assert.strictEqual(wrongTeam.status, "missingTeam");
    assert.lengthOf(requests, 0);
    yield* official.read({ provider: "xai", key, now, teamId: "test-team" });
    yield* official.read({ provider: "anthropic", key, now });
    yield* official.read({ provider: "kimi-global", key, now });
    yield* official.read({ provider: "minimax-cn", key, now });
    const result = yield* official.readPlan({ provider: "minimax-plan-cn", key, now });
    assert.strictEqual(result.status, "ok");
    assert.lengthOf(result.accounts[0]?.windows ?? [], 2);
    assert.deepEqual(
      requests.map(({ url }) => url.origin + url.pathname),
      [
        "https://management-api.x.ai/v1/billing/teams/test-team/usage",
        "https://api.anthropic.com/v1/organizations/analytics/cost",
        "https://api.moonshot.ai/v1/users/me/balance",
        "https://api.minimaxi.com/account/query_balance",
        "https://www.minimaxi.com/v1/token_plan/remains",
      ],
    );
    const xai = requests[0];
    assert.strictEqual(xai?.init?.method, "POST");
    const xaiBody: unknown = yield* Effect.promise(() => new Response(xai?.init?.body).json());
    assert.deepEqual(xaiBody, {
      analyticsRequest: {
        timeRange: {
          startTime: "2026-10-28 00:00:00",
          endTime: "2026-11-03 04:00:00",
          timezone: "Etc/GMT",
        },
        timeUnit: "TIME_UNIT_DAY",
        values: [{ name: "usd", aggregation: "AGGREGATION_SUM" }],
        groupBy: [],
        filters: [],
      },
    });
    const anthropic = requests[1];
    assert.strictEqual(new Headers(anthropic?.init?.headers).get("x-api-key"), "example-test-key");
    assert.strictEqual(anthropic?.url.searchParams.get("starting_at"), "2026-10-28T00:00:00.000Z");
    assert.isTrue(
      requests.every(({ init }) => init?.credentials === "omit" && init.redirect === "error"),
    );
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, (url, init) => {
      const target = new URL(String(url));
      requests.push({ url: target, init });
      return Promise.resolve(
        Response.json(target.pathname.endsWith("/remains") ? miniMaxPlan : {}),
      );
    }),
  );
});

it.effect(
  "uses the official host, rejects redirects and returns only sanitized access errors",
  () => {
    const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
    return Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const result = yield* makeOfficialUsageProvider(http).read({
        provider: "openrouter",
        key: Redacted.make("example-test-key"),
        now: 0,
      });
      assert.deepEqual(result, { status: "invalidCredentials", amounts: [], accounts: [] });
      assert.lengthOf(requests, 1);
      const request = requests[0];
      assert.strictEqual(request?.url, "https://openrouter.ai/api/v1/credits");
      assert.strictEqual(request?.init?.redirect, "error");
      assert.strictEqual(request?.init?.credentials, "omit");
      assert.strictEqual(
        new Headers(request?.init?.headers).get("authorization"),
        "Bearer example-test-key",
      );
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, (url, init) => {
        requests.push({ url: String(url), init });
        return Promise.resolve(Response.json({ message: "example-test-key" }, { status: 403 }));
      }),
    );
  },
);

it.effect(
  "uses published billing and quota endpoints and preserves each provider's native units",
  () => {
    const routes = new Map<string, string>();
    return Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const official = makeOfficialUsageProvider(http);
      const key = Redacted.make("test-vendor-key");
      const now = Date.parse("2026-11-21T12:00:00.000Z");
      for (const [provider, amount] of [
        ["vercel-ai-gateway", { kind: "credits", amount: 13.75 }],
        ["aimlapi", { kind: "credits", amount: 42_000 }],
        ["novita", { kind: "balance", currency: "USD", amount: 12.3456 }],
      ] as const) {
        const reading = yield* official.read({ provider, key, now });
        assert.strictEqual(reading.status, "ok");
        assert.deepEqual(reading.amounts, [amount]);
      }
      const go = yield* official.readPlan({ provider: "opencode-go", key, now });
      assert.strictEqual(go.status, "ok");
      assert.deepEqual(
        go.accounts[0]?.windows.map(({ kind, usedPercent }) => [kind, usedPercent]),
        [
          ["session", 30],
          ["weekly", 100],
          ["monthly", 50],
        ],
      );
      assert.strictEqual(go.accounts[0]?.windows[2]?.resetsAt, "2026-12-01T00:00:00.000Z");
      for (const provider of ["glm-plan-cn", "glm-plan-global"] as const) {
        const glm = yield* official.readPlan({ provider, key, now });
        assert.strictEqual(glm.status, "ok");
        assert.deepEqual(
          glm.accounts[0]?.windows.map(({ kind, usedPercent }) => [kind, usedPercent]),
          [
            ["session", 54],
            ["monthly", 42],
          ],
        );
      }
      assert.deepEqual(
        [...routes],
        [
          ["https://ai-gateway.vercel.sh/v1/credits", "Bearer test-vendor-key"],
          ["https://api.aimlapi.com/v1/billing/balance", "Bearer test-vendor-key"],
          ["https://api.novita.ai/openapi/v1/billing/balance/detail", "Bearer test-vendor-key"],
          ["https://opencode.ai/inference/go/v1/usage", "Bearer test-vendor-key"],
          ["https://open.bigmodel.cn/api/monitor/usage/quota/limit", "test-vendor-key"],
          ["https://api.z.ai/api/monitor/usage/quota/limit", "test-vendor-key"],
        ],
      );
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, (url, init) => {
        const target = new URL(String(url));
        routes.set(target.href, new Headers(init?.headers).get("authorization") ?? "");
        switch (target.hostname) {
          case "ai-gateway.vercel.sh":
            assert.strictEqual(new Headers(init?.headers).get("ai-gateway-auth-method"), "api-key");
            return Promise.resolve(Response.json({ balance: "13.75" }));
          case "api.aimlapi.com":
            return Promise.resolve(Response.json({ balance: 42_000 }));
          case "api.novita.ai":
            return Promise.resolve(Response.json({ cashBalance: "123456" }));
          case "opencode.ai":
            return Promise.resolve(
              Response.json({
                usage: {
                  rolling: { status: "ok", percent: 30, resetsAt: "2026-11-21T15:00:00.000Z" },
                  weekly: {
                    status: "rate-limited",
                    percent: 100,
                    resetsAt: "2026-11-23T00:00:00.000Z",
                  },
                  monthly: { status: "ok", percent: 50, resetsAt: "2026-12-01T00:00:00.000Z" },
                },
              }),
            );
          default:
            return Promise.resolve(
              Response.json({
                data: {
                  limits: [
                    { type: "TOKENS_LIMIT", percentage: 54 },
                    { type: "TIME_LIMIT", percentage: 42 },
                  ],
                },
              }),
            );
        }
      }),
    );
  },
);
