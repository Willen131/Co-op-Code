import type { ExpertToolName, TextGeneratorKind } from "@coop-code/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/http";

import { expertError, type ExpertDelegationError } from "./expertErrors.ts";
import {
  ExpertOutputCaps,
  expertOutputCacheKey,
  lowerExpertOutputLimit,
} from "./expertOutputLimits.ts";
import { containsExpertCredential, containsExpertValueCredential } from "./promptSecrets.ts";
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
      readonly results: ReadonlyArray<{
        readonly id: string;
        readonly tool?: string;
        readonly content: string;
      }>;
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

const decodeDraft = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function accumulator(kind: TextGeneratorKind, apiKey: string) {
  let text = "";
  let finish = "";
  let model = "";
  let ended = false;
  let frames = 0;
  const events = new Set<string>();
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
    if (index < 0 || index >= 8) throw new Error("tool_index_limit");
    const current = calls.get(index) ?? { id: "", name: "", arguments: "" };
    calls.set(index, {
      id: current.id + id,
      name: current.name + name,
      arguments: current.arguments + args,
    });
  };

  function recordFinish(reason: unknown) {
    const stop = string(reason);
    if (!stop) return;
    if (finish && stop !== finish) throw new Error("conflicting_finish");
    finish = stop;
  }

  function frame(raw: string) {
    if (!raw.trim()) return;
    frames++;
    if (raw.trim() === "[DONE]") {
      events.add("done");
      ended = true;
      return;
    }
    const payload = record(JSON.parse(raw));
    if (payload.error || payload.type === "error") throw new Error("provider_error_event");
    if (kind === "openaiCompatible") {
      model = string(payload.model) || model;
      use(payload.usage);
      const choice = record(items(payload.choices)[0]);
      const message = record(choice.delta ?? choice.message);
      if (payload.usage) events.add("usage");
      if (choice.delta || choice.message) events.add("message");
      if (message.tool_calls) events.add("tools");
      privateReasoning += string(message.reasoning_content);
      text += string(message.content);
      for (const [n, entry] of items(message.tool_calls).entries()) {
        const tool = record(entry);
        const fn = record(tool.function);
        add(integer(tool.index) ?? n, string(tool.id), string(fn.name), string(fn.arguments));
      }
      const stop =
        string(choice.finish_reason) ||
        string(message.finish_reason) ||
        string(payload.finish_reason);
      recordFinish(stop);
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
    if (
      [
        "message_start",
        "content_block_start",
        "content_block_delta",
        "message_delta",
        "message_stop",
        "message",
      ].includes(string(payload.type))
    )
      events.add(string(payload.type));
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
        recordFinish(delta.stop_reason);
        use(payload.usage);
        break;
      case "message_stop":
        ended = true;
        break;
      case "message":
        model = string(payload.model);
        use(payload.usage);
        recordFinish(payload.stop_reason);
        ended = true;
        for (const [n, v] of items(payload.content).entries()) addBlock(record(v), n);
        break;
    }
  }

  const knownFinish = [
    "stop",
    "end_turn",
    "stop_sequence",
    "tool_calls",
    "tool_use",
    "length",
    "max_tokens",
    "content_filter",
    "sensitive",
    "network_error",
    "insufficient_system_resource",
    "aborted",
    "refusal",
    "pause_turn",
  ];
  const failure = (reason: string, retryable = false) =>
    expertError(
      "upstream",
      `Expert response: ${reason}; finish=${knownFinish.includes(finish) ? finish : finish ? "other" : "missing"}; events=${[...events].join(",") || "none"}; frames=${frames}; content_chars=${text.length}; reasoning_chars=${privateReasoning.length}; calls=${calls.size}; output_tokens=${usage.output ?? "unknown"}.`,
      retryable,
    );
  const result = () => {
    const tools = [...calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, c]) => ({
        ...c,
        arguments: c.arguments || "{}",
      }));
    const toolFinish = finish === "tool_calls" || finish === "tool_use";
    if (
      (finish === "length" || finish === "max_tokens") &&
      !tools.length &&
      (kind !== "anthropic" || ended)
    ) {
      const decoded = decodeDraft(text);
      if (
        containsExpertCredential(text, apiKey) ||
        (Option.isSome(decoded) && containsExpertValueCredential(decoded.value, apiKey))
      )
        return expertError(
          "blocked_secret",
          "The truncated draft contains credential-like content.",
        );
      const error = failure("provider_stop");
      truncatedTurns.set(error, { draft: text.trim().slice(0, 12_000), usage });
      return error;
    }
    if (!finish) return failure("missing_finish", true);
    if (!toolFinish && !["stop", "end_turn", "stop_sequence"].includes(finish))
      return failure(
        knownFinish.includes(finish) ? "provider_stop" : "unknown_finish",
        ["insufficient_system_resource", "network_error"].includes(finish),
      );
    if (!ended && kind === "anthropic") return failure("missing_message_stop", true);
    if (
      toolFinish !== tools.length > 0 ||
      new Set(tools.map(({ id }) => id)).size !== tools.length ||
      tools.some(({ id, name }) => !id || !name || id.length > 128 || name.length > 64)
    )
      return failure("invalid_tool_sequence");
    if (!toolFinish && !text.trim()) return failure("empty_response", true);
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
  return {
    frame,
    result,
    failure,
  };
}

const maxSseBodyBytes = 4 * 1024 * 1024;
const maxJsonBodyChars = 300_000;
// Keep partial text off serializable errors, logs and spans.
const truncatedTurns = new WeakMap<
  ExpertDelegationError,
  { draft: string; usage: ExpertTokenUsage }
>();
export const truncatedExpertTurn = (error: ExpertDelegationError) => truncatedTurns.get(error);

export const glmFlashModel = "glm-5.3-flash";

const effortTokens = { low: 3200, medium: 6000, high: 8192 } as const;

const outputCaps = new ExpertOutputCaps();

export const requestExpertTurn = Effect.fn("ExpertModel.turn")(function* (
  connection: TextGeneratorConnection,
  kind: TextGeneratorKind,
  input: {
    readonly model: string;
    readonly system: string;
    readonly messages: ReadonlyArray<ExpertMessage>;
    readonly tools: ReadonlyArray<ExpertToolName>;
    readonly effort: keyof typeof effortTokens;
    readonly lengthRecovery?: boolean;
    readonly claimRetry?: () => boolean;
    readonly onActivity?: () => void;
  },
): Effect.fn.Return<ExpertAssistantTurn, ExpertDelegationError, HttpClient.HttpClient> {
  const base = new URL(connection.baseUrl);
  const host = base.hostname;
  const key = expertOutputCacheKey(kind, base, input.model);
  const requested = effortTokens[input.effort];
  const initialCap = Math.min(
    requested,
    outputCaps.get(key, yield* Clock.currentTimeMillis) ?? requested,
  );
  const tools = input.tools.map((name) => ({ name, ...toolDefs[name] }));
  const request = (max: number) =>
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
              : input.lengthRecovery && input.model === glmFlashModel && input.effort === "low"
                ? { reasoning_effort: input.effort, response_format: { type: "json_object" } }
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
  const state = accumulator(kind, connection.apiKey);
  const send = (cap: number) =>
    http
      .execute(request(cap))
      .pipe(
        Effect.mapError((error) =>
          state.failure(
            error.reason._tag === "TransportError" ? "transport_error" : "request_error",
            error.reason._tag === "TransportError",
          ),
        ),
      );
  let response = yield* send(initialCap);
  let reducedCap: number | undefined;
  if (response.status === 400 || response.status === 422) {
    let bytes = 0;
    const body = yield* response.stream.pipe(
      Stream.takeWhile((chunk) => (bytes += chunk.byteLength) <= 16_384),
      Stream.decodeText(),
      Stream.mkString,
      Effect.option,
    );
    const cap =
      bytes <= 16_384 && Option.isSome(body)
        ? lowerExpertOutputLimit(body.value, initialCap)
        : undefined;
    if (cap !== undefined && (input.claimRetry?.() ?? true)) {
      yield* Effect.logDebug("Reduced expert output budget").pipe(
        Effect.annotateLogs({ requested_tokens: initialCap, reduced_tokens: cap }),
      );
      response = yield* send(cap);
      reducedCap = cap;
    }
  }
  if (response.status < 200 || response.status >= 300) {
    return yield* expertError(
      "upstream",
      `The selected expert API returned HTTP ${response.status}.`,
      response.status === 429 || (response.status >= 500 && response.status <= 599),
    );
  }
  const apply = (raw: string) =>
    Effect.try({
      try: () => state.frame(raw),
      catch: (cause) =>
        state.failure(
          cause instanceof Error &&
            ["tool_index_limit", "provider_error_event", "conflicting_finish"].includes(
              cause.message,
            )
            ? cause.message
            : "invalid_json_frame",
        ),
    });
  const streaming = response.headers["content-type"]?.toLowerCase().includes("text/event-stream");
  let receivedBytes = 0;
  const body = response.stream.pipe(
    Stream.mapError(() => state.failure("stream_interrupted", true)),
    Stream.tap((chunk) => {
      receivedBytes += chunk.byteLength;
      return streaming && receivedBytes > maxSseBodyBytes
        ? Effect.fail(
            state.failure(
              `response_size_limit; received_bytes=${receivedBytes}; limit_bytes=${maxSseBodyBytes}`,
            ),
          )
        : Effect.void;
    }),
    Stream.decodeText(),
  );
  if (streaming) {
    let data = "";
    const flush = Effect.fnUntraced(function* () {
      if (data === "") return;
      yield* apply(data);
      input.onActivity?.();
      data = "";
    });
    yield* body.pipe(
      Stream.splitLines,
      Stream.runForEach(
        Effect.fnUntraced(function* (line) {
          if (!line) yield* flush();
          else if (line.startsWith("data:")) data += (data ? "\n" : "") + line.slice(5).trimStart();
        }),
      ),
    );
    yield* flush();
  } else {
    let text = "";
    yield* body.pipe(
      Stream.runForEach((part) => {
        if (part.length) input.onActivity?.();
        text += part;
        return text.length <= maxJsonBodyChars
          ? Effect.void
          : Effect.fail(
              state.failure(
                `response_size_limit; received_bytes=${receivedBytes}; received_chars=${text.length}; limit_chars=${maxJsonBodyChars}`,
              ),
            );
      }),
    );
    yield* apply(text);
  }
  const value = state.result();
  if (!("role" in value)) return yield* value;
  if (reducedCap !== undefined)
    outputCaps.remember(key, reducedCap, yield* Clock.currentTimeMillis);
  return value;
});
