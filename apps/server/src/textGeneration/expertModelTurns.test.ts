import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";

import { requestExpertTurn, truncatedExpertTurn, type ExpertMessage } from "./expertModelTurns.ts";

const connection = {
  baseUrl: "https://api.deepseek.com",
  apiKey: "fixture",
  label: "Test",
};
const json = (value: unknown) => JSON.stringify(value);
const sse = (...frames: ReadonlyArray<unknown>) =>
  new Response(
    frames.map((frame) => `data: ${frame === "[DONE]" ? frame : json(frame)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
const turn = {
  model: "deepseek-flash",
  system: "Summarize the findings.",
  messages: [{ role: "user", text: "Read the docs." }] as ReadonlyArray<ExpertMessage>,
  effort: "medium",
  tools: ["read_file"],
} as const;

it.effect(
  "keeps private reasoning on the same API during tool rounds and assembles the final response",
  () =>
    Effect.gen(function* () {
      const upstream = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          sse(
            {
              model: "deepseek-flash",
              choices: [{ delta: { reasoning_content: "provider-private " } }],
            },
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_0",
                        function: { name: "read_file", arguments: '{"pa' },
                      },
                    ],
                  },
                },
              ],
            },
            {
              choices: [
                {
                  delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"foo.ts"}' } }] },
                  finish_reason: "tool_calls",
                },
              ],
            },
            "[DONE]",
          ),
        )
        .mockResolvedValueOnce(
          sse(
            { choices: [{ delta: { content: '{"status":"completed","sum' } }] },
            { choices: [{ delta: { content: 'mary":"File was read."}' }, finish_reason: "stop" }] },
            {
              choices: [],
              usage: { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 80 },
            },
            "[DONE]",
          ),
        );
      const provide = <A, E>(
        effect: Effect.Effect<A, E, import("effect/http/HttpClient").HttpClient>,
      ) =>
        effect.pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, upstream),
        );
      const onActivity = vi.fn<() => void>();
      const first = yield* provide(
        requestExpertTurn(connection, "openaiCompatible", { ...turn, onActivity }),
      );
      expect(onActivity.mock.calls).toEqual([[], [], [], []]);
      expect(first.calls).toEqual([
        { id: "call_0", name: "read_file", arguments: '{"path":"foo.ts"}' },
      ]);
      const second = yield* provide(
        requestExpertTurn(connection, "openaiCompatible", {
          ...turn,
          messages: [
            ...turn.messages,
            first,
            { role: "tools", results: [{ id: "call_0", content: "data" }] },
          ],
        }),
      );
      expect(String(upstream.mock.calls[1]?.[1]?.body)).toContain(
        '"reasoning_content":"provider-private "',
      );
      expect(String(upstream.mock.calls[1]?.[1]?.body)).toContain('"tool_call_id":"call_0"');
      expect(String(upstream.mock.calls[0]?.[1]?.body)).toContain('"reasoning_effort":"high"');
      expect(second).toMatchObject({
        text: '{"status":"completed","summary":"File was read."}',
        usage: {
          input: 100,
          output: 20,
          cached: 80,
        },
      });
    }),
);

it.effect.each(["openaiCompatible", "anthropic"] as const)(
  "reports progress without exposing text across %s fragments",
  (kind) =>
    Effect.gen(function* () {
      const parts = [
        '{"summar":"ignored",',
        ...'"summary"',
        " ".repeat(128),
        ":",
        " ".repeat(128),
        '"\\u00',
        '41\\"',
        '文"',
        ',"summary":"later"}',
      ];
      const visible = parts.map((part) =>
        kind === "anthropic"
          ? { type: "content_block_delta", delta: { type: "text_delta", text: part } }
          : { choices: [{ delta: { content: part } }] },
      );
      const frames =
        kind === "anthropic"
          ? [
              {
                type: "content_block_start",
                content_block: { type: "thinking", thinking: '{"summary":"private"}' },
              },
              ...visible,
              { type: "message_delta", delta: { stop_reason: "end_turn" } },
              { type: "message_stop" },
            ]
          : [
              { choices: [{ delta: { reasoning_content: '{"summary":"private"}' } }] },
              ...visible,
              { choices: [{ finish_reason: "stop" }] },
              "[DONE]",
            ];
      let activity = 0;
      const result = yield* requestExpertTurn(connection, kind, {
        ...turn,
        onActivity: () => {
          activity++;
        },
      }).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, async () => sse(...frames)),
      );
      expect(result.text).toBe(parts.join(""));
      expect(activity).toBe(frames.length);
    }),
);

it.effect("redacts escaped credential-like text before keeping a length-recovery draft", () =>
  Effect.gen(function* () {
    const content = '{"summary":"Bearer test-value"}'.replace("Bearer", "Bea\\u0072er");
    const error = yield* requestExpertTurn(connection, "openaiCompatible", turn).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, async () =>
        sse({ choices: [{ delta: { content }, finish_reason: "length" }] }, "[DONE]"),
      ),
      Effect.flip,
    );
    expect(truncatedExpertTurn(error)?.draft).toBe('{"summary":"<REDACTED>"}');
  }),
);

it.effect("rejects an escaped configured key before retaining a truncated JSON draft", () =>
  Effect.gen(function* () {
    const content = JSON.stringify({ summary: "x".repeat(12_000) + "fixture" }).replace(
      "fixture",
      "fixt\\u0075re",
    );
    const error = yield* requestExpertTurn(connection, "openaiCompatible", turn).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, async () =>
        sse({ choices: [{ delta: { content }, finish_reason: "length" }] }, "[DONE]"),
      ),
      Effect.flip,
    );
    expect(error.code).toBe("blocked_secret");
  }),
);

it.effect.each(["length", "content_filter", "insufficient_system_resource", "secret-finish-value"])(
  "reports safe finish diagnostics for %s",
  (reason) =>
    Effect.gen(function* () {
      const error = yield* requestExpertTurn(connection, "openaiCompatible", turn).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, async () =>
          sse(
            { choices: [{ delta: { reasoning_content: "secret-text" }, finish_reason: reason }] },
            "[DONE]",
          ),
        ),
        Effect.flip,
      );
      expect(error.detail).toContain("finish=" + (reason.startsWith("secret") ? "other" : reason));
      expect(error.detail).not.toContain("secret");
      expect(!!error.retryable).toBe(reason === "insufficient_system_resource");
    }),
);

it.effect(
  "accepts a gateway terminal reason on the final payload and ignores trailing usage-only frames",
  () =>
    Effect.gen(function* () {
      const result = yield* requestExpertTurn(connection, "openaiCompatible", turn).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, async () =>
          sse(
            { choices: [{ delta: { reasoning_content: "private", content: "answer" } }] },
            { choices: [], finish_reason: "stop" },
            { choices: [], usage: { completion_tokens: 17 } },
            "[DONE]",
          ),
        ),
      );
      expect(result.text).toBe("answer");
      expect(result.usage.output).toBe(17);
    }),
);

it.effect.each(["usage", "conflict"] as const)(
  "handles a trailing Anthropic %s delta after a terminal reason",
  (trailer) =>
    Effect.gen(function* () {
      const response = sse(
        { type: "content_block_delta", delta: { type: "text_delta", text: "answer" } },
        { type: "message_delta", delta: { stop_reason: "end_turn" } },
        {
          type: "message_delta",
          ...(trailer === "conflict" && { delta: { stop_reason: "max_tokens" } }),
          usage: { output_tokens: 17 },
        },
        { type: "message_stop" },
      );
      const result = yield* requestExpertTurn(connection, "anthropic", turn).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, async () => response),
        Effect.result,
      );
      if (trailer === "usage") {
        expect(result).toMatchObject({ success: { text: "answer", usage: { output: 17 } } });
      } else {
        expect(result).toMatchObject({
          failure: { detail: expect.stringContaining("conflicting_finish") },
        });
      }
    }),
);

it.effect("rejects a DONE marker without a tool-call finish reason", () =>
  Effect.gen(function* () {
    const error = yield* requestExpertTurn(connection, "openaiCompatible", turn).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, async () =>
        sse(
          {
            choices: [
              {
                delta: {
                  tool_calls: [{ id: "a", function: { name: "read_file", arguments: "{}" } }],
                },
              },
            ],
          },
          "[DONE]",
        ),
      ),
      Effect.flip,
    );
    expect(error.detail).toContain("missing_finish");
    expect(error.detail).toContain("calls=1");
  }),
);

it.effect.each(["invalid_json_frame", "provider_error_event", "conflicting_finish"] as const)(
  "diagnoses %s without exposing the frame",
  (category) =>
    Effect.gen(function* () {
      const reply =
        category === "invalid_json_frame"
          ? new Response("malformed-private-value")
          : category === "provider_error_event"
            ? sse({ error: { message: "private-value" } })
            : sse(
                {
                  choices: [
                    { delta: { content: "private-value" }, finish_reason: "content_filter" },
                  ],
                },
                { choices: [], finish_reason: "stop" },
                "[DONE]",
              );
      const error = yield* requestExpertTurn(connection, "openaiCompatible", turn).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, async () => reply),
        Effect.flip,
      );
      expect(error.detail).toContain(category);
      expect(error.detail).not.toContain("private-value");
      expect(error.retryable).toBeFalsy();
    }),
);

it.effect("reads verbose SSE framing for a small reasoning turn", () =>
  Effect.gen(function* () {
    const frame = { id: "x".repeat(600), choices: [{ delta: { reasoning_content: "r" } }] };
    const result = yield* requestExpertTurn(connection, "openaiCompatible", turn).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, async () =>
        sse(
          ...Array.from({ length: 1024 }, () => frame),
          { choices: [{ delta: { content: "answer" }, finish_reason: "stop" }] },
          "[DONE]",
        ),
      ),
    );
    expect(result.text).toBe("answer");
    expect(result.privateReasoning?.length).toBe(1024);
  }),
);

it.effect.each([0, 1])(
  "counts all SSE body bytes, including UTF-8 and CRLF (excess %s)",
  (excess) =>
    Effect.gen(function* () {
      const limit = 4 * 1024 * 1024;
      const tail =
        '\r\n\r\ndata: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\r\n\r\ndata: [DONE]\r\n\r\n';
      const prefix = ":" + "\u754c".repeat(90000);
      const body =
        prefix +
        "x".repeat(limit + excess - new TextEncoder().encode(prefix + tail).byteLength) +
        tail;
      const bytes = new TextEncoder().encode(body);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 2));
          controller.enqueue(bytes.subarray(2, limit));
          if (excess) controller.enqueue(bytes.subarray(limit));
          controller.close();
        },
      });
      const request = requestExpertTurn(connection, "openaiCompatible", turn).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(
          FetchHttpClient.Fetch,
          async () => new Response(stream, { headers: { "content-type": "text/event-stream" } }),
        ),
      );
      if (excess) {
        const error = yield* Effect.flip(request);
        expect(error.detail).toContain("response_size_limit");
        expect(error.detail).toContain("received_bytes=4194305");
        expect(error.detail).toContain("limit_bytes=4194304");
        expect(error.retryable).toBeFalsy();
      } else expect((yield* request).text).toBe("ok");
    }),
);

it.effect("keeps the non-streaming JSON cap in characters and reports the byte count", () =>
  Effect.gen(function* () {
    const error = yield* requestExpertTurn(connection, "openaiCompatible", turn).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(
        FetchHttpClient.Fetch,
        async () => new Response("\u754c".repeat(300001)),
      ),
      Effect.flip,
    );
    expect(error.detail).toContain(
      "received_bytes=900003; received_chars=300001; limit_chars=300000",
    );
  }),
);

it.effect.each([
  ["low", 4096],
  ["medium", 8192],
  ["high", 16384],
] as const)("sends the %s output cap with and without tools", ([effort, cap]) =>
  Effect.gen(function* () {
    for (const host of ["api.openai.com", "api.deepseek.com", "api.anthropic.com"])
      for (const tools of [turn.tools, []] as const) {
        const upstream = vi.fn<typeof fetch>(async () =>
          host === "api.anthropic.com"
            ? new Response(
                JSON.stringify({
                  type: "message",
                  stop_reason: "end_turn",
                  content: [{ type: "text", text: "answer" }],
                }),
              )
            : sse({ choices: [{ delta: { content: "answer" }, finish_reason: "stop" }] }, "[DONE]"),
        );
        yield* requestExpertTurn(
          { ...connection, baseUrl: "https://" + host },
          host === "api.anthropic.com" ? "anthropic" : "openaiCompatible",
          { ...turn, tools, effort },
        ).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, upstream),
        );
        expect(
          JSON.parse(String(upstream.mock.calls[0]?.[1]?.body))[
            host === "api.openai.com" ? "max_completion_tokens" : "max_tokens"
          ],
        ).toBe(cap);
      }
  }),
);

it.effect.each([
  ["api.openai.com", "openaiCompatible", 400, "max_completion_tokens must be <= 4096", 4096],
  ["gateway.test", "openaiCompatible", 422, "max_tokens valid range [1, 4096]", 4096],
  ["gateway.test", "anthropic", 400, "max_tokens exceeds the output limit", 8192],
  ["older-model.test", "openaiCompatible", 400, "max_output_tokens must be at most 2048", 2048],
] as const)(
  "negotiates and reuses an accepted output budget at %s (%s)",
  ([host, kind, status, message, cap]) =>
    Effect.gen(function* () {
      const upstream = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ error: { message } }, { status }))
        .mockImplementation(async () =>
          kind === "anthropic"
            ? Response.json({
                type: "message",
                content: [{ type: "text", text: "answer" }],
                stop_reason: "end_turn",
              })
            : sse({ choices: [{ delta: { content: "answer" }, finish_reason: "stop" }] }, "[DONE]"),
        );
      const run = (effort: "high" | "medium" | "low") =>
        requestExpertTurn({ ...connection, baseUrl: "https://" + host }, kind, {
          ...turn,
          model: "negotiated-" + kind,
          effort,
          tools: effort === "high" ? turn.tools : [],
          lengthRecovery: effort === "low",
        }).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, upstream),
        );
      yield* run("high");
      yield* run("medium");
      yield* run("low");
      expect(
        upstream.mock.calls.map(([, init]) => {
          const body = JSON.parse(String(init?.body));
          return body.max_completion_tokens ?? body.max_tokens;
        }),
      ).toEqual([16384, cap, cap, Math.min(4096, cap)]);
    }),
);

it.effect.each([400, 503])("does not learn from a failed downgrade (HTTP %s)", (status) =>
  Effect.gen(function* () {
    const rejected = () =>
      Response.json(
        { error: { param: "max_tokens", message: "must be <= 4096" } },
        { status: 400 },
      );
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(rejected())
      .mockResolvedValueOnce(new Response("max_tokens must be <= 2048", { status }))
      .mockResolvedValueOnce(new Response("invalid unrelated field", { status: 422 }));
    const run = requestExpertTurn(connection, "openaiCompatible", {
      ...turn,
      model: "failed-" + status,
      effort: "high",
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
      Effect.flip,
    );
    expect((yield* run).detail).toContain("HTTP " + status);
    expect((yield* run).detail).toContain("HTTP 422");
    expect(
      upstream.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).max_tokens),
    ).toEqual([16384, 4096, 16384]);
  }),
);

it.effect("cancels while reading the validation error without sending another request", () =>
  Effect.gen(function* () {
    const reading = yield* Deferred.make<void>();
    const upstream = vi.fn<typeof fetch>(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull() {
                Deferred.doneUnsafe(reading, Effect.void);
              },
            },
            { highWaterMark: 0 },
          ),
          { status: 400 },
        ),
    );
    const pending = yield* requestExpertTurn(connection, "openaiCompatible", turn).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
      Effect.forkChild,
    );
    yield* Deferred.await(reading);
    yield* Fiber.interrupt(pending);
    expect(upstream).toHaveBeenCalledTimes(1);
  }),
);

it.effect("declines oversized error bodies even when the prefix names an output limit", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(
      async () => new Response("max_tokens must be <= 4096" + " ".repeat(16384), { status: 422 }),
    );
    const error = yield* requestExpertTurn(connection, "openaiCompatible", turn).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
      Effect.flip,
    );
    expect(error.detail).toContain("HTTP 422");
    expect(upstream).toHaveBeenCalledTimes(1);
  }),
);

it.effect.each([400, 401, 403, 422, 429, 503])("classifies HTTP %s for broker retry", (status) =>
  Effect.gen(function* () {
    const message =
      status === 400 || status === 422
        ? "maximum context length exceeded; max_tokens must be <= 4096"
        : "max_tokens must be <= 4096";
    const upstream = vi.fn<typeof fetch>(async () => new Response(message, { status }));
    const error = yield* requestExpertTurn(connection, "openaiCompatible", turn).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
      Effect.flip,
    );
    expect(error.code).toBe("upstream");
    expect(!!error.retryable).toBe(status === 429 || status >= 500);
    expect(upstream).toHaveBeenCalledTimes(1);
  }),
);

it.effect("fails closed when the Anthropic stream ends while building a tool call", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(
      sse(
        { type: "message_start", message: { model: "claude-test", usage: { input_tokens: 7 } } },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "a", name: "read_file", input: {} },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"path":' },
        },
      ),
    );
    const failure = yield* requestExpertTurn(connection, "anthropic", turn).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
      Effect.flip,
    );
    expect(failure).toMatchObject({ code: "upstream", retryable: true });
  }),
);
