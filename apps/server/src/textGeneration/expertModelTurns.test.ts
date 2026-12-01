import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";

import { requestExpertTurn, type ExpertMessage } from "./expertModelTurns.ts";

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
  preview: () => Effect.void,
} as const;

it.effect(
  "keeps private reasoning on the same API during tool rounds and previews only the result summary",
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
      const previews: string[] = [];
      const provide = <A, E>(
        effect: Effect.Effect<A, E, import("effect/http/HttpClient").HttpClient>,
      ) =>
        effect.pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, upstream),
        );
      const first = yield* provide(requestExpertTurn(connection, "openaiCompatible", turn));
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
          preview: (text) => Effect.sync(() => void previews.push(text)),
        }),
      );
      expect(String(upstream.mock.calls[1]?.[1]?.body)).toContain(
        '"reasoning_content":"provider-private "',
      );
      expect(String(upstream.mock.calls[1]?.[1]?.body)).toContain('"tool_call_id":"call_0"');
      expect(String(upstream.mock.calls[0]?.[1]?.body)).toContain('"reasoning_effort":"high"');
      expect(previews).toEqual(["File was read."]);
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
    expect(failure).toMatchObject({ code: "upstream" });
  }),
);
