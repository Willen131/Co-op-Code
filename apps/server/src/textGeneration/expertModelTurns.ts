import type { ExpertToolName, TextGeneratorKind } from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/http";

import { expertError, type ExpertDelegationError } from "./expertErrors.ts";
import type { ExpertImage } from "./ExpertContext.ts";
import {
  anthropicRequest,
  endpoint,
  type TextGeneratorConnection,
} from "./textGeneratorDrivers.ts";

export interface ExpertToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

export interface ExpertTokenUsage {
  readonly input: number | null;
  readonly output: number | null;
  readonly cached: number | null;
}

export interface ExpertAssistantTurn {
  readonly role: "assistant";
  readonly text: string;
  readonly calls: ReadonlyArray<ExpertToolCall>;
  readonly usage: ExpertTokenUsage;
  readonly model?: string | undefined;
  /** Provider-only fields needed to continue an in-flight tool exchange. */
  readonly privateReasoning?: string | undefined;
  readonly privateBlocks?: ReadonlyArray<RecordValue>;
}

export type ExpertMessage =
  | { readonly role: "user"; readonly text: string; readonly images?: ReadonlyArray<ExpertImage> }
  | ExpertAssistantTurn
  | {
      readonly role: "tools";
      readonly results: ReadonlyArray<{ readonly id: string; readonly content: string }>;
    };

const stringField = { type: "string" };
const object = (properties: object, required: ReadonlyArray<string>) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const lines = object({ start: { type: "integer" }, end: { type: "integer" } }, ["start", "end"]);
const paths = { type: "array", items: stringField, maxItems: 8 };
const toolDefs = {
  read_file: {
    description:
      "Read text from one workspace-relative path, optionally by 1-based inclusive line range.",
    input: object({ path: stringField, lines }, ["path"]),
  },
  git_diff: {
    description: "Read bounded tracked changes in the current workspace.",
    input: object({ paths }, []),
  },
  search_public: {
    description:
      "Search for public evidence. Pass the likely publisher's official URLs to read them first.",
    input: object(
      { query: stringField, official_urls: { type: "array", items: stringField, maxItems: 5 } },
      ["query"],
    ),
  },
  fetch_official: {
    description: "Read one public HTTPS document and return its source ID and a short excerpt.",
    input: object({ url: stringField }, ["url"]),
  },
  write_file: {
    description:
      "Propose one exact text replacement in an existing workspace file. The user must approve this edit.",
    input: object({ path: stringField, expected: stringField, replacement: stringField }, [
      "path",
      "expected",
      "replacement",
    ]),
  },
} satisfies Record<ExpertToolName, { readonly description: string; readonly input: object }>;

function openAiMessages(messages: ReadonlyArray<ExpertMessage>) {
  return messages.flatMap((message): ReadonlyArray<unknown> => {
    switch (message.role) {
      case "tools":
        return message.results.map(({ id, content }) => ({
          role: "tool",
          tool_call_id: id,
          content,
        }));
      case "assistant":
        return [
          {
            role: "assistant",
            content: message.text || null,
            ...(message.privateReasoning ? { reasoning_content: message.privateReasoning } : {}),
            ...(message.calls.length
              ? {
                  tool_calls: message.calls.map(({ id, name, arguments: args }) => ({
                    id,
                    type: "function",
                    function: { name, arguments: args },
                  })),
                }
              : {}),
          },
        ];
      case "user":
        return [
          {
            role: "user",
            content: message.images?.length
              ? [
                  { type: "text", text: message.text },
                  ...message.images.map(({ mediaType, data }) => ({
                    type: "image_url",
                    image_url: { url: `data:${mediaType};base64,${data}` },
                  })),
                ]
              : message.text,
          },
        ];
    }
  });
}

function anthropicMessages(messages: ReadonlyArray<ExpertMessage>) {
  return messages.map((message) => {
    switch (message.role) {
      case "tools":
        return {
          role: "user",
          content: message.results.map(({ id, content }) => ({
            type: "tool_result",
            tool_use_id: id,
            content,
          })),
        };
      case "assistant":
        return {
          role: "assistant",
          content: [
            ...(message.privateBlocks ?? []),
            ...(message.text ? [{ type: "text", text: message.text }] : []),
            ...message.calls.map(({ id, name, arguments: args }) => ({
              type: "tool_use",
              id,
              name,
              input: JSON.parse(args) as unknown,
            })),
          ],
        };
      case "user":
        return {
          role: "user",
          content: [
            { type: "text", text: message.text },
            ...(message.images ?? []).map(({ mediaType, data }) => ({
              type: "image",
              source: { type: "base64", media_type: mediaType, data },
            })),
          ],
        };
    }
  });
}

type RecordValue = Readonly<Record<string, unknown>>;
const record = (v: unknown): RecordValue =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as RecordValue) : {};
const string = (v: unknown) => (typeof v === "string" ? v : "");
const integer = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
const items = (v: unknown): ReadonlyArray<unknown> => (Array.isArray(v) ? v : []);

function accumulator(kind: TextGeneratorKind) {
  let text = "";
  let finish = "";
  let model = "";
  let ended = false;
  let privateReasoning = "";
  const privateBlocks = new Map<number, RecordValue>();
  let usage: ExpertTokenUsage = { input: null, output: null, cached: null };
  const calls = new Map<number, { id: string; name: string; arguments: string }>();

  const use = (value: unknown) => {
    const o = record(value);
    if (kind === "anthropic") {
      const cached = integer(o.cache_read_input_tokens);
      const input = integer(o.input_tokens);
      usage = {
        input:
          input === null
            ? usage.input
            : input + (cached ?? 0) + (integer(o.cache_creation_input_tokens) ?? 0),
        output: integer(o.output_tokens) ?? usage.output,
        cached: cached ?? usage.cached,
      };
    } else {
      usage = {
        input: integer(o.prompt_tokens) ?? usage.input,
        output: integer(o.completion_tokens) ?? usage.output,
        cached:
          integer(record(o.prompt_tokens_details).cached_tokens) ??
          integer(o.prompt_cache_hit_tokens) ??
          usage.cached,
      };
    }
  };

  const add = (index: number, id: string, name: string, args: string) => {
    if (index < 0 || index >= 8) throw new Error("Too many tool calls");
    const current = calls.get(index) ?? { id: "", name: "", arguments: "" };
    calls.set(index, {
      id: current.id + id,
      name: current.name + name,
      arguments: current.arguments + args,
    });
  };

  function frame(raw: string) {
    if (!raw.trim()) return;
    if (raw.trim() === "[DONE]") {
      ended = true;
      return;
    }
    const payload = record(JSON.parse(raw));
    if (payload.error || payload.type === "error") throw new Error("Upstream stream error");
    if (kind === "openaiCompatible") {
      model = string(payload.model) || model;
      use(payload.usage);
      const choice = record(items(payload.choices)[0]);
      const message = record(choice.delta ?? choice.message);
      privateReasoning += string(message.reasoning_content);
      text += string(message.content);
      for (const [n, entry] of items(message.tool_calls).entries()) {
        const tool = record(entry);
        const fn = record(tool.function);
        add(integer(tool.index) ?? n, string(tool.id), string(fn.name), string(fn.arguments));
      }
      finish = string(choice.finish_reason) || finish;
      if (choice.message && finish) ended = true;
      return;
    }
    const index = integer(payload.index) ?? 0;
    const block = record(payload.content_block);
    const delta = record(payload.delta);
    const addBlock = (value: RecordValue, n: number) => {
      if (value.type === "text") text += string(value.text);
      if (value.type === "thinking" || value.type === "redacted_thinking")
        privateBlocks.set(n, value);
      if (value.type === "tool_use") {
        const input = record(value.input);
        add(
          n,
          string(value.id),
          string(value.name),
          Object.keys(input).length ? JSON.stringify(input) : "",
        );
      }
    };
    switch (payload.type) {
      case "message_start": {
        const message = record(payload.message);
        model = string(message.model);
        use(message.usage);
        break;
      }
      case "content_block_start":
        addBlock(block, index);
        break;
      case "content_block_delta":
        if (delta.type === "text_delta") text += string(delta.text);
        if (delta.type === "input_json_delta") add(index, "", "", string(delta.partial_json));
        if (delta.type === "thinking_delta" || delta.type === "signature_delta") {
          const privateBlock = privateBlocks.get(index);
          if (privateBlock?.type === "thinking") {
            const key = delta.type === "thinking_delta" ? "thinking" : "signature";
            privateBlocks.set(index, {
              ...privateBlock,
              [key]: string(privateBlock[key]) + string(delta[key]),
            });
          }
        }
        break;
      case "message_delta":
        finish = string(delta.stop_reason);
        use(payload.usage);
        break;
      case "message_stop":
        ended = true;
        break;
      case "message":
        model = string(payload.model);
        use(payload.usage);
        finish = string(payload.stop_reason);
        ended = true;
        for (const [n, v] of items(payload.content).entries()) addBlock(record(v), n);
        break;
    }
  }

  const result = () => {
    const tools = [...calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, c]) => ({
        ...c,
        arguments: c.arguments || "{}",
      }));
    const toolFinish = finish === "tool_calls" || finish === "tool_use";
    if (
      (!ended && kind === "anthropic") ||
      (toolFinish
        ? tools.length === 0
        : tools.length > 0 || !["stop", "end_turn", "stop_sequence"].includes(finish)) ||
      (!toolFinish && !text.trim()) ||
      new Set(tools.map(({ id }) => id)).size !== tools.length ||
      tools.some(({ id, name }) => !id || !name || id.length > 128 || name.length > 64)
    ) {
      return null;
    }
    return {
      role: "assistant" as const,
      text,
      calls: tools,
      usage,
      model: model || undefined,
      ...(privateReasoning ? { privateReasoning } : {}),
      ...(privateBlocks.size ? { privateBlocks: [...privateBlocks.values()] } : {}),
    };
  };
  return { frame, result, text: () => text };
}

const upstream = () =>
  expertError("upstream", "The selected expert API did not return a complete turn.");
const decodePreview = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String));
const effortTokens = { low: 1000, medium: 2400, high: 4200 } as const;

export const requestExpertTurn = Effect.fn("ExpertModel.turn")(function* <E, R>(
  connection: TextGeneratorConnection,
  kind: TextGeneratorKind,
  input: {
    readonly model: string;
    readonly system: string;
    readonly messages: ReadonlyArray<ExpertMessage>;
    readonly tools: ReadonlyArray<ExpertToolName>;
    readonly effort: keyof typeof effortTokens;
    readonly preview: (text: string) => Effect.Effect<void, E, R>;
  },
): Effect.fn.Return<ExpertAssistantTurn, ExpertDelegationError | E, HttpClient.HttpClient | R> {
  const max = effortTokens[input.effort];
  const host = new URL(connection.baseUrl).hostname;
  const tools = input.tools.map((name) => ({ name, ...toolDefs[name] }));
  const request =
    kind === "anthropic"
      ? anthropicRequest(
          HttpClientRequest.post(endpoint(connection, "/messages")),
          connection,
        ).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            model: input.model,
            max_tokens: max,
            system: input.system,
            stream: true,
            messages: anthropicMessages(input.messages),
            ...(tools.length
              ? {
                  tools: tools.map(({ name, description, input: input_schema }) => ({
                    name,
                    description,
                    input_schema,
                  })),
                }
              : {}),
          }),
        )
      : HttpClientRequest.post(endpoint(connection, "/chat/completions")).pipe(
          HttpClientRequest.bearerToken(connection.apiKey),
          HttpClientRequest.bodyJsonUnsafe({
            model: input.model,
            stream: true,
            stream_options: { include_usage: true },
            ...(host === "api.openai.com" ? { max_completion_tokens: max } : { max_tokens: max }),
            ...(host === "api.deepseek.com"
              ? {
                  thinking: { type: input.effort === "low" ? "disabled" : "enabled" },
                  ...(input.effort === "low"
                    ? {}
                    : {
                        reasoning_effort: input.effort === "high" ? "max" : "high",
                      }),
                }
              : {}),
            messages: [
              { role: "system", content: input.system },
              ...openAiMessages(input.messages),
            ],
            ...(tools.length
              ? {
                  tools: tools.map(({ name, description, input: parameters }) => ({
                    type: "function",
                    function: { name, description, parameters },
                  })),
                }
              : {}),
          }),
        );
  const http = yield* HttpClient.HttpClient;
  const response = yield* http.execute(request).pipe(Effect.mapError(upstream));
  if (response.status < 200 || response.status >= 300) {
    return yield* expertError(
      "upstream",
      `The selected expert API returned HTTP ${response.status}.`,
    );
  }
  const state = accumulator(kind);
  const apply = (raw: string) => Effect.try({ try: () => state.frame(raw), catch: upstream });
  if (response.headers["content-type"]?.includes("text/event-stream")) {
    let data = "";
    let received = 0;
    let shown = false;
    const flush = Effect.fnUntraced(function* () {
      if (data === "") return;
      yield* apply(data);
      data = "";
      if (shown) return;
      const match = /"summary"\s*:\s*("(?:[^"\\]|\\.)*")/u.exec(state.text());
      if (match?.[1]) {
        shown = true;
        const preview = yield* decodePreview(match[1]).pipe(Effect.mapError(upstream));
        yield* input.preview(preview);
      }
    });
    yield* response.stream.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.mapError(upstream),
      Stream.runForEach(
        Effect.fnUntraced(function* (line) {
          received += line.length;
          if (received > 300_000) return yield* upstream();
          if (!line) yield* flush();
          else if (line.startsWith("data:")) data += (data ? "\n" : "") + line.slice(5).trimStart();
        }),
      ),
    );
    yield* flush();
  } else {
    let text = "";
    yield* response.stream.pipe(
      Stream.decodeText(),
      Stream.mapError(upstream),
      Stream.runForEach((part) => {
        text += part;
        return text.length <= 300_000 ? Effect.void : Effect.fail(upstream());
      }),
    );
    yield* apply(text);
  }
  const value = state.result();
  if (value === null) return yield* upstream();
  return value;
});
