import { it } from "@effect/vitest";
import {
  type ApiDelegationSettings,
  type ManagedPolicySummary,
  ProviderDriverKind,
  ProviderInstanceId,
  type TextGeneratorConfig,
} from "@coop-code/contracts";
import * as SecretResolver from "@coop-code/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import * as TextGenerators from "./TextGenerators.ts";

const ID = ProviderInstanceId.make("router");

const layer = (
  generator: Partial<TextGeneratorConfig>,
  policy?: ManagedPolicySummary,
  apiDelegation?: ApiDelegationSettings,
) =>
  Layer.effect(TextGenerators.TextGenerators, TextGenerators.make).pipe(
    Layer.provideMerge(
      ServerSettings.layerTest(
        {
          textGenerators: {
            [ID]: { kind: "openaiCompatible", baseUrl: "https://api.test/v1", ...generator },
          },
          ...(apiDelegation ? { apiDelegation } : {}),
        },
        policy,
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
  );

const request = {
  operation: "generateThreadTitle",
  cwd: "/unused",
  prompt: "Name this thread.",
  outputSchema: Schema.Struct({ title: Schema.String }),
  modelSelection: { instanceId: ID, model: "some/model" },
} as const;

it.effect("delegates once to the configured API and uses public search only for research", () =>
  Effect.gen(function* () {
    const delegation = {
      enabled: true,
      target: request.modelSelection,
      rule: "",
      credentialGuardMode: "block" as const,
    };
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ apiKey: "test-key" }, undefined, delegation)),
    );
    const upstream = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "en.wikipedia.org") {
        expect(url.searchParams.get("q")).toBe("SQLite WAL");
        expect(new Headers(init?.headers).get("authorization")).toBeNull();
        return Response.json({
          pages: [{ key: "SQLite", title: "SQLite", excerpt: "<span>Concurrent</span> reads" }],
        });
      }
      expect(url.href).toBe("https://api.test/v1/chat/completions");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe(request.modelSelection.model);
      expect(body.messages[0].content).toContain("Compare the public excerpts.");
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content: "## Findings" } }],
      });
    });
    const delegate = (purpose: "research" | "analysis") =>
      generators
        .delegate({
          purpose,
          prompt: "Compare the public excerpts.",
          searchQuery: "SQLite WAL",
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(yield* delegate("analysis")).toEqual({
      status: "ok",
      answerMarkdown: "## Findings",
      sources: [],
    });
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(yield* delegate("research")).toEqual({
      status: "ok",
      answerMarkdown: "## Findings",
      sources: [{ title: "SQLite", url: "https://en.wikipedia.org/wiki/SQLite" }],
    });
    expect(upstream).toHaveBeenCalledTimes(3);
    for (const field of [
      { prompt: "test-key" },
      { searchQuery: "Bearer audit-marker" },
      { officialUrls: ["https://docs.python.org/test-key"] },
    ]) {
      const rejected = yield* generators
        .delegate({
          purpose: "research",
          prompt: "Research the docs",
          ...field,
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
      expect(rejected.status).toBe("blocked_secret");
    }
    expect(upstream).toHaveBeenCalledTimes(3);
    const declined = yield* generators
      .delegate(
        {
          purpose: "analysis",
          prompt: "Private material selected for review.",
        },
        (_target, scope) => {
          expect(scope).toMatch(
            /^Context: \d+ chars; files: 0; diffs: 0; history: 0; images: 0; sources: 0\.$/u,
          );
          return Effect.succeed(false);
        },
      )
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(declined.status).toBe("unavailable");
    expect(upstream).toHaveBeenCalledTimes(3);
    const requestBody = String(upstream.mock.calls[2]?.[1]?.body);
    expect(requestBody).toContain("Concurrent reads");
    expect(requestBody).not.toContain("<span>");
    upstream.mockResolvedValueOnce(
      Response.json({
        choices: [{ finish_reason: "stop", message: { content: "Bearer audit-marker" } }],
      }),
    );
    expect((yield* delegate("analysis")).status).toBe("blocked_secret");
  }),
);

it.effect("makes no API calls while disabled or when a prompt contains a credential", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>();
    const defaults = yield* TextGenerators.TextGenerators.pipe(Effect.provide(layer({})));
    const prompt = { purpose: "analysis", prompt: "A public excerpt." } as const;
    expect(
      yield* defaults.delegate(prompt).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    ).toMatchObject({ status: "unavailable" });
    const enabled = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(
        layer({}, undefined, {
          enabled: true,
          target: request.modelSelection,
          rule: "",
          credentialGuardMode: "block" as const,
        }),
      ),
    );
    expect(
      yield* enabled
        .delegate({ ...prompt, prompt: "API_KEY=secret123" })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    ).toMatchObject({ status: "blocked_secret" });
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect.each([
  {
    kind: "openaiCompatible",
    path: "/v1/chat/completions",
    auth: ["authorization", "Bearer secret"],
    reply: { choices: [{ finish_reason: "stop", message: { content: '{"title":"Fix login"}' } }] },
  },
  {
    kind: "anthropic",
    path: "/v1/messages",
    auth: ["x-api-key", "secret"],
    reply: { stop_reason: "end_turn", content: [{ type: "text", text: '{"title":"Fix login"}' }] },
  },
] as const)("$kind generates structured text with its API's request shape", (api) =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      expect(new URL(String(url)).pathname).toBe(api.path);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get(api.auth[0])).toBe(api.auth[1]);
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("some/model");
      expect(body.messages).toEqual([{ role: "user", content: "Name this thread." }]);
      return Response.json(api.reply);
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ kind: api.kind, apiKey: "secret" })),
    );
    const run = yield* generators.runner(ID);
    expect(run).toBeDefined();
    const result = yield* run!(request).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(result).toEqual({ title: "Fix login" });
    expect(yield* generators.runner(ProviderInstanceId.make("codex"))).toBeUndefined();

    upstream.mockResolvedValueOnce(
      Response.json({ error: { message: "Incorrect API key provided" } }, { status: 401 }),
    );
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toMatch(/rejected the API key: Incorrect API key provided$/);
  }),
);

it.effect("a turned-off text generator fails instead of calling its API", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>();
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ enabled: false, label: "OpenRouter" })),
    );
    const run = yield* generators.runner(ID);
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toBe("OpenRouter is off. Turn it on in Settings → Providers.");
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect.each([
  {
    name: "DeepSeek",
    kind: "openaiCompatible",
    baseUrl: "https://api.deepseek.com",
    modelPath: "/models",
    messagePath: "/chat/completions",
    displayNameField: "name",
    reply: { choices: [{ finish_reason: "stop", message: { content: "OK" } }] },
  },
  {
    name: "MiniMax",
    kind: "anthropic",
    baseUrl: "https://api.minimax.io/anthropic/v1",
    modelPath: "/anthropic/v1/models",
    messagePath: "/anthropic/v1/messages",
    displayNameField: "display_name",
    reply: { stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] },
  },
] as const)("$name lists live model IDs using its own endpoint and credentials", (api) =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      const target = new URL(String(url));
      expect(target.origin).toBe(new URL(api.baseUrl).origin);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fake-test-key");
      expect(new Headers(init?.headers).has("x-api-key")).toBe(false);
      if (init?.method === "GET") {
        expect(target.pathname).toBe(api.modelPath);
        return Response.json({
          data: [
            { id: "vendor-model-b", [api.displayNameField]: null },
            { id: "vendor-model-a", [api.displayNameField]: "Vendor Model A" },
            { id: "vendor-model-b", [api.displayNameField]: null },
          ],
        });
      }
      expect(target.pathname).toBe(api.messagePath);
      expect(JSON.parse(String(init?.body)).model).toBe("vendor-model-a");
      return Response.json(api.reply);
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ kind: api.kind, baseUrl: api.baseUrl, apiKey: "fake-test-key" })),
    );
    const mockFetch = Effect.provideService(FetchHttpClient.Fetch, upstream);
    expect((yield* generators.listModels({ id: ID }).pipe(mockFetch)).models).toEqual([
      { id: "vendor-model-a", name: "Vendor Model A" },
      { id: "vendor-model-b", name: "vendor-model-b" },
    ]);
    expect(upstream).toHaveBeenCalledTimes(1);
    yield* generators.listModels({ id: ID, test: true, model: "vendor-model-a" }).pipe(mockFetch);
    expect(upstream).toHaveBeenCalledTimes(3);
  }),
);

it.effect("lists models once per config, following Anthropic pagination, until refreshed", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url) => {
      const parsed = new URL(String(url));
      expect(parsed.pathname).toBe("/v1/models");
      return parsed.searchParams.get("after_id") === "claude-b"
        ? Response.json({ data: [{ id: "claude-a" }], has_more: false })
        : Response.json({
            data: [{ id: "claude-b", display_name: "Claude B" }],
            has_more: true,
            last_id: "claude-b",
          });
    });
    const program = Effect.gen(function* () {
      const generators = yield* TextGenerators.TextGenerators;
      const settings = yield* ServerSettings.ServerSettingsService;
      const list = (refresh?: boolean) =>
        generators
          .listModels({ id: ID, ...(refresh ? { refresh } : {}) })
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

      expect((yield* list()).models).toEqual([
        { id: "claude-a", name: "claude-a" },
        { id: "claude-b", name: "Claude B" },
      ]);
      yield* list();
      expect(upstream).toHaveBeenCalledTimes(2);

      yield* list(true);
      expect(upstream).toHaveBeenCalledTimes(4);

      yield* settings.updateSettings({
        textGenerators: {
          [ID]: {
            kind: "anthropic",
            baseUrl: "https://api.test/v1",
            apiKey: "rotated",
            enabled: true,
          },
        },
      });
      yield* list();
      expect(upstream).toHaveBeenCalledTimes(6);
    });
    yield* program.pipe(Effect.provide(layer({ kind: "anthropic", apiKey: "secret" })));
  }),
);

it.effect("checks unsaved settings, keeping the saved key behind a redaction marker", () =>
  Effect.gen(function* () {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
      return String(url).endsWith("/chat/completions")
        ? Response.json({
            model: JSON.parse(String(init?.body)).model,
            choices: [{ finish_reason: "stop", message: { content: "OK" } }],
          })
        : Response.json({ data: [{ id: "model-a" }] });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ apiKey: "saved-key" })),
    );
    const list = (id: string, config: Partial<TextGeneratorConfig>) =>
      generators
        .listModels({
          id: ProviderInstanceId.make(id),
          config: {
            kind: "openaiCompatible",
            baseUrl: "https://new.test/v1",
            apiKey: "",
            enabled: true,
            ...config,
          },
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

    expect((yield* list("draft", { apiKey: "typed-key" })).models).toEqual([
      { id: "model-a", name: "model-a" },
    ]);
    yield* list(ID, { apiKey: SECRET_REDACTED, baseUrl: "https://api.test/v1" });
    // The saved key goes only to the endpoint it was saved for.
    yield* list(ID, { apiKey: SECRET_REDACTED });
    expect(seen).toEqual([
      { url: "https://new.test/v1/models", auth: "Bearer typed-key" },
      { url: "https://api.test/v1/models", auth: "Bearer saved-key" },
      { url: "https://new.test/v1/models", auth: null },
    ]);

    // Listing alone proves nothing about the key on some APIs; a test asks the model itself.
    const tested = yield* generators
      .listModels({ id: ID, test: true, model: "chosen/model" })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(tested.testedModel).toBe("chosen/model");
    expect(seen.at(-1)).toEqual({
      url: "https://api.test/v1/chat/completions",
      auth: "Bearer saved-key",
    });

    // An allow-list names agent drivers only, so no unsaved config may reach an API either.
    const managed = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(
        layer(
          { apiKey: "saved-key" },
          {
            organization: "Example Corp",
            lockedSettings: [],
            limits: {
              providers: {
                allowedDrivers: [ProviderDriverKind.make("codex")],
                lockedInstanceFields: {},
              },
            },
          },
        ),
      ),
    );
    const requestsBefore = seen.length;
    const refused = yield* managed
      .listModels({
        id: ProviderInstanceId.make("draft"),
        config: {
          kind: "openaiCompatible",
          baseUrl: "https://new.test/v1",
          apiKey: "k",
          enabled: true,
        },
        test: true,
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.flip);
    expect(refused.detail).toContain("policy");
    expect(seen).toHaveLength(requestsBefore);
  }),
);
