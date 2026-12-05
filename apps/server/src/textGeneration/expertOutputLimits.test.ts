import { expect, it } from "vite-plus/test";
import {
  expertOutputCacheKey,
  ExpertOutputCaps,
  lowerExpertOutputLimit,
} from "./expertOutputLimits.ts";

it.each([
  ["max_tokens must be <= 4096", 8192, 4096],
  ["max_tokens: 8192 > 4096, which is the maximum allowed number of output tokens", 8192, 4096],
  ["max_tokens exceeds the model's limit", 16384, 8192],
  ["max_tokens exceeds the model's limit", 8192, 4096],
  ["The model example was not found. max_tokens must be <= 4096", 8192, undefined],
  [
    "Input and output tokens together exceed the limit; max_tokens must be <= 4096",
    8192,
    undefined,
  ],
  ["requested max_completion_tokens 8192 exceeds the maximum allowed value of 4,096", 8192, 4096],
  ["max_output_tokens must be at most 2500", 3200, 2500],
  ["The maximum for max_output_tokens is 512.", 3200, 512],
  [JSON.stringify({ error: { param: "max_tokens", message: "must be <= 3000" } }), 6000, 3000],
  [
    JSON.stringify({
      detail: [
        {
          loc: ["body", "max_tokens"],
          type: "less_than_equal",
          msg: "Input should be less than or equal to 4096",
          ctx: { le: 4096 },
          input: 8192,
        },
      ],
    }),
    8192,
    4096,
  ],
  ["max_tokens is too large", 6000, 4096],
  ["max_tokens exceeds the supported limit", 4096, 2048],
  ["max_tokens exceeds the limit", 2048, 1024],
  ["max_tokens is too high", 1024, undefined],
  ["max_tokens must be <= 4096", 3200, undefined],
  ["max_tokens must be <= 3200", 3200, undefined],
  ["max_tokens must be <= 255", 3200, undefined],
  ["max_tokens must be <= 256", 3200, 256],
  ["max_tokens must be <= 4096.5", 8192, undefined],
  ["max_tokens must be <= 1e3", 8192, undefined],
  ["max_tokens must be <= 4096 because this exceeds the maximum context length", 8192, undefined],
  [
    JSON.stringify({
      error: { code: "context_length_exceeded", message: "max_tokens must be <= 4096" },
    }),
    8192,
    undefined,
  ],
  [
    JSON.stringify({
      error: { type: "insufficient_quota", message: "max_tokens must be <= 4096" },
    }),
    8192,
    undefined,
  ],
  [
    JSON.stringify({ error: { code: "model_not_found", message: "max_tokens is too large" } }),
    8192,
    undefined,
  ],
  [
    JSON.stringify({ error: { param: "top_k", message: "max_tokens must be <= 4096" } }),
    8192,
    undefined,
  ],
  [
    JSON.stringify({
      error: { param: "max_tokens", message: "context window exhausted; at most 512" },
    }),
    8192,
    undefined,
  ],
  ["max_tokens is valid; temperature must be <= 4096", 8192, undefined],
  ["max_tokens: must be at least 1024", 8192, undefined],
  ["max_tokens must be an integer", 8192, undefined],
  ["Maximum output length 4096", 8192, undefined],
] as const)("interprets %s for budget %s", (body, sent, expected) => {
  expect(lowerExpertOutputLimit(body, sent)).toBe(expected);
});

it("isolates provider, origin, deployment and model without retaining URL credentials", () => {
  const key = (url: string, model = "m") =>
    expertOutputCacheKey("openaiCompatible", new URL(url), model);
  const route = "https://example.test/deploy/one";
  const id = key(route);
  expect(key("https://user:pass@EXAMPLE.test:443/deploy/one/?token=fixture#fragment")).toBe(id);
  expect(id).toMatch(/^[a-f0-9]{64}$/u);
  expect(key(route + "/two")).not.toBe(id);
  expect(key("https://example.test:9443/deploy/one")).not.toBe(id);
  expect(key(route, "other")).not.toBe(id);
  expect(expertOutputCacheKey("anthropic", new URL(route), "m")).not.toBe(id);
});

it("expires learned budgets, evicts the oldest at capacity and keeps concurrent lower limits", () => {
  const caps = new ExpertOutputCaps();
  for (let i = 0; i < 128; i++) caps.remember(String(i), 4096, 0);
  caps.remember("0", 2048, 1);
  caps.remember("0", 4096, 2);
  caps.remember("128", 1024, 3);
  expect(caps.get("1", 3)).toBeUndefined();
  expect(caps.get("0", 3)).toBe(2048);
  expect(caps.get("128", 3_600_002)).toBe(1024);
  expect(caps.get("128", 3_600_003)).toBeUndefined();
});
