import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ExpertDelegationEnvelope,
  type ExpertProfile,
} from "@coop-code/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { FetchHttpClient } from "effect/http";
import { vi } from "vite-plus/test";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ExpertActivity from "./ExpertActivity.ts";
import * as ExpertContext from "./ExpertContext.ts";
import * as ExpertTurnBroker from "./ExpertTurnBroker.ts";
import * as OfficialResearch from "./officialResearch.ts";
import * as TextGenerators from "./TextGenerators.ts";
import { expertError } from "./expertErrors.ts";
import type { ExpertAssistantTurn } from "./expertModelTurns.ts";

const instanceId = ProviderInstanceId.make("expert-api");
const profile = {
  name: "Architecture",
  instanceId,
  model: "expert-test",
  allowWorkspaceContext: true,
  allowWorkspaceWrites: true,
} satisfies ExpertProfile;
const caller: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "test",
  client: undefined,
  thread: {
    threadId: ThreadId.make("parent"),
    providerSessionId: "parent-session",
    providerInstanceId: instanceId,
  },
};
const analysis: ExpertDelegationEnvelope = {
  routing: { specialist: "Architecture" },
  task: { purpose: "analysis", objective: "Compare the alternatives." },
};
const research: ExpertDelegationEnvelope = {
  routing: {},
  task: {
    purpose: "research",
    objective: "Research the Python release.",
    search_query: "Python releases",
  },
};
const usage = { input: 12, output: 6, cached: 5 };
const assistant = (summary: string): ExpertAssistantTurn => ({
  role: "assistant",
  text: JSON.stringify({ status: "completed", summary }),
  calls: [],
  usage,
});
const toolTurn = (...calls: ExpertAssistantTurn["calls"]): ExpertAssistantTurn => ({
  role: "assistant",
  text: "",
  calls,
  usage,
});
const officialExcerpt = "Python 3.15.2 was released on October 25, 2026.";
const verifiedReply = {
  ...assistant("Found a published release."),
  text: JSON.stringify({
    status: "completed",
    summary: "Found a published release.",
    claims: [
      {
        statement: "Python 3.15.2 was published.",
        support: [{ source_id: "source-1", quote: officialExcerpt }],
      },
    ],
  }),
};
const unsupportedReply = {
  ...verifiedReply,
  text: JSON.stringify({
    status: "completed",
    summary: "There are still unsupported claims.",
    claims: [
      {
        statement: "Python 3.15.2 was published.",
        support: [{ source_id: "source-1", quote: officialExcerpt }],
      },
      {
        statement: "Invented evidence.",
        support: [{ source_id: "source-1", quote: "unsupported quote" }],
      },
    ],
  }),
};

const setup = Effect.fn("ExpertTurnBrokerTest.setup")(function* (options: {
  readonly api: TextGenerators.TextGenerators["Service"]["expertTurn"];
  readonly defaultSpecialist?: string;
  readonly canWrite?: boolean;
  readonly approve?: ExpertActivity.ExpertParentTurn["approve"];
  readonly cancelled?: Effect.Effect<void>;
  readonly reader?: Partial<ExpertContext.ExpertContextReader>;
}) {
  const read = vi.fn<ExpertContext.ExpertContextReader["read"]>(() =>
    Effect.succeed("export const audited = true;"),
  );
  const diff = vi.fn<ExpertContext.ExpertContextReader["diff"]>(() =>
    Effect.succeed("diff --git a/main.ts b/main.ts"),
  );
  const image = vi.fn<ExpertContext.ExpertContextReader["image"]>(() =>
    Effect.succeed({ mediaType: "image/png", data: "YWJj" }),
  );
  const history = vi.fn<ExpertContext.ExpertContextReader["history"]>(() =>
    Effect.succeed("User asked for a review"),
  );
  const applied = vi.fn();
  const approve = vi.fn<ExpertActivity.ExpertParentTurn["approve"]>(
    options.approve ?? (() => Effect.die("Unexpected write approval")),
  );
  const report = vi.fn<ExpertActivity.ExpertParentTurn["report"]>(() => Effect.void);
  const official = vi.fn<OfficialResearch.OfficialResearch["Service"]["read"]>((url) =>
    Effect.succeed({ title: "Python releases", url: url.href, excerpt: officialExcerpt }),
  );
  const open = vi.fn<ExpertContext.ExpertContext["Service"]["open"]>(() =>
    Effect.succeed({
      scope: "fixture",
      read,
      diff,
      image,
      history,
      prepareWrite: (input) =>
        Effect.succeed({
          path: input.path,
          preview: "one edit",
          apply: Effect.sync(() => void applied()),
        }),
      ...options.reader,
    }),
  );
  const broker = yield* ExpertTurnBroker.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({
          textGenerators: {
            [instanceId]: {
              kind: "openaiCompatible",
              baseUrl: "https://api.example.com",
              apiKey: "fixture",
            },
          },
          apiDelegation: {
            enabled: true,
            target: { instanceId, model: profile.model },
            specialists: [profile],
            ...(options.defaultSpecialist === undefined
              ? {}
              : { defaultSpecialist: options.defaultSpecialist }),
            rule: "",
          },
        }),
        Layer.mock(TextGenerators.TextGenerators)({ expertTurn: options.api }),
        Layer.succeed(ExpertContext.ExpertContext, { open }),
        Layer.succeed(ExpertActivity.ExpertActivity, {
          open: (scope) =>
            Effect.succeed({
              threadId: scope.thread?.threadId ?? ThreadId.make("absent"),
              mayRequestEdits: options.canWrite ?? true,
              report,
              approve,
              cancelled: options.cancelled ?? Effect.never,
            }),
        }),
        Layer.succeed(OfficialResearch.OfficialResearch, { read: official }),
        FetchHttpClient.layer.pipe(
          Layer.provide(
            Layer.succeed(FetchHttpClient.Fetch, async () => {
              throw new Error("Unexpected public search in the broker fixture");
            }),
          ),
        ),
        NodeCrypto.layer,
      ),
    ),
  );
  return { broker, read, diff, image, history, applied, approve, report, official, open };
});

describe("ExpertTurnBroker", () => {
  it.effect("uses the default named expert and assembles its authorized context", () =>
    Effect.gen(function* () {
      const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
        Effect.succeed(assistant("Reviewed.")),
      );
      const { broker, read, diff, image, history } = yield* setup({
        api,
        defaultSpecialist: profile.name,
      });
      const result = yield* broker.run(
        {
          ...analysis,
          routing: {},
          context_refs: [
            { kind: "file", path: "src/main.ts", lines: { start: 4, end: 6 } },
            { kind: "git_diff", paths: ["src/main.ts"] },
            { kind: "image", path: "ui.png" },
            { kind: "parent_history", parent_history_mode: "summary" },
          ],
        },
        caller,
      );
      expect(result).toMatchObject({
        status: "completed",
        specialist_used: { profile: "Architecture", model: "expert-test" },
      });
      expect(read).toHaveBeenCalledWith({
        kind: "file",
        path: "src/main.ts",
        lines: { start: 4, end: 6 },
      });
      expect(diff).toHaveBeenCalledWith(["src/main.ts"]);
      expect(image).toHaveBeenCalledWith("ui.png");
      expect(history).toHaveBeenCalledWith("summary");
      expect(api.mock.calls[0]?.[1].messages[0]).toMatchObject({
        text: expect.stringContaining("export const audited = true;"),
        images: [{ mediaType: "image/png", data: "YWJj" }],
      });
    }),
  );

  it.effect(
    "reads the official original first, validates evidence, and accepts a retained targeted follow-up",
    () =>
      Effect.gen(function* () {
        const api = vi
          .fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
            Effect.succeed(verifiedReply),
          )
          .mockReturnValueOnce(Effect.succeed(unsupportedReply))
          .mockReturnValueOnce(Effect.succeed(unsupportedReply));
        const { broker, official } = yield* setup({ api });
        const initial = yield* broker.run(research, caller);
        expect(official.mock.calls[0]?.[0].href).toBe("https://www.python.org/downloads/");
        expect(api.mock.calls[0]?.[1].messages[0]).toMatchObject({
          text: expect.stringContaining(officialExcerpt),
        });
        expect(initial).toMatchObject({
          status: "needs_clarification",
          sources: [
            {
              type: "official",
              url: "https://www.python.org/downloads/",
              excerpt: officialExcerpt,
            },
          ],
          claims: [{ statement: "Python 3.15.2 was published.", source_ids: ["source-1"] }],
        });
        if (!initial.delegate_session_id) throw new Error("Missing retained ID");
        const followUp = {
          ...research,
          task: { ...research.task, objective: "Only verify the date." },
          routing: {
            session_mode: "retained" as const,
            delegate_session_id: initial.delegate_session_id,
          },
        };
        const continued = yield* broker.run(followUp, caller);
        expect(continued.delegate_session_id).toBe(initial.delegate_session_id);
        expect(continued.status).toBe("needs_clarification");
        expect(api.mock.calls[1]?.[1].messages[0]).toMatchObject({
          text: expect.stringContaining("Prior verified handoff"),
        });
        expect(yield* broker.run(followUp, caller)).toMatchObject({
          status: "completed",
          delegate_session_id: initial.delegate_session_id,
        });
        expect(official).toHaveBeenCalledTimes(1);
        const releasePage = "https://www.python.org/downloads/release/python-3152/";
        yield* broker.run(
          { ...followUp, task: { ...followUp.task, official_urls: [releasePage] } },
          caller,
        );
        expect(official.mock.calls.map(([url]) => url.href)).toEqual([
          "https://www.python.org/downloads/",
          releasePage,
        ]);
        expect(
          yield* broker.run(followUp, {
            ...caller,
            thread: { ...caller.thread!, threadId: ThreadId.make("different") },
          }),
        ).toMatchObject({ status: "failed", error: { code: "session_unavailable" } });
      }),
  );

  it.effect(
    "settles all tools before the next model request and rejects an unfinished round at the limit",
    () =>
      Effect.gen(function* () {
        const a = { id: "one", name: "read_file", arguments: '{"path":"src/main.ts"}' };
        const b = { id: "two", name: "git_diff", arguments: "{}" };
        const api = vi
          .fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>()
          .mockReturnValueOnce(Effect.succeed(toolTurn(a, b)))
          .mockReturnValueOnce(Effect.succeed(assistant("Reviewed.")))
          .mockReturnValueOnce(Effect.succeed(toolTurn(a)));
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const { broker, diff } = yield* setup({
          api,
          reader: {
            read: () =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as("reviewed"),
              ),
          },
        });
        const pending = yield* broker.run(analysis, caller).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        expect(api).toHaveBeenCalledTimes(1);
        expect(diff).not.toHaveBeenCalled();
        yield* Deferred.succeed(release, undefined);
        const returned = yield* Fiber.join(pending);
        expect(returned).toMatchObject({
          status: "completed",
          usage: { tool_rounds: 1, input_tokens: 24 },
        });
        expect(api.mock.calls[1]?.[1].messages.at(-1)).toMatchObject({
          role: "tools",
          results: [
            { id: "one", content: "reviewed" },
            { id: "two", content: expect.stringContaining("diff") },
          ],
        });
        expect(
          yield* broker.run({ ...analysis, governance: { max_tool_rounds: 0 } }, caller),
        ).toMatchObject({ status: "failed", error: { code: "tool_round_limit" } });
      }),
  );

  it.effect(
    "rejects a narrower parent, an opted-out profile, hidden tools, and nested delegation",
    () =>
      Effect.gen(function* () {
        const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
          Effect.succeed(toolTurn({ id: "one", name: "api_delegate", arguments: "{}" })),
        );
        const { broker, open } = yield* setup({ api, canWrite: false });
        expect(
          yield* broker.run({ ...analysis, governance: { access: "workspace_write" } }, caller),
        ).toMatchObject({ status: "failed", error: { code: "capability_denied" } });
        expect(
          yield* broker.run(
            {
              ...analysis,
              routing: {},
              context_refs: [{ kind: "file", path: "src/main.ts" }],
            },
            caller,
          ),
        ).toMatchObject({ status: "failed", error: { code: "capability_denied" } });
        expect(
          yield* broker.run(analysis, { ...caller, thread: { ...caller.thread!, subagent: true } }),
        ).toMatchObject({ status: "failed", error: { code: "depth_limit" } });
        expect(open).not.toHaveBeenCalled();
        expect(api).not.toHaveBeenCalled();
        expect(yield* broker.run(analysis, caller)).toMatchObject({
          status: "failed",
          error: { code: "capability_denied" },
        });
      }),
  );

  it.effect(
    "keeps the expert turn waiting on an exact edit until the parent approval resolves",
    () =>
      Effect.gen(function* () {
        const api = vi
          .fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>()
          .mockReturnValueOnce(
            Effect.succeed(
              toolTurn({
                id: "edit",
                name: "write_file",
                arguments: '{"path":"src/main.ts","expected":"before","replacement":"after"}',
              }),
            ),
          )
          .mockReturnValueOnce(Effect.succeed(assistant("Edit applied.")));
        const asked = yield* Deferred.make<void>();
        const accept = yield* Deferred.make<boolean>();
        const { broker, applied } = yield* setup({
          api,
          approve: () =>
            Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(accept))),
        });
        const pending = yield* broker
          .run(
            {
              ...analysis,
              governance: { access: "workspace_write", allowed_tools: ["write_file"] },
            },
            caller,
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(asked);
        expect(api).toHaveBeenCalledTimes(1);
        expect(applied).not.toHaveBeenCalled();
        yield* Deferred.succeed(accept, true);
        expect(yield* Fiber.join(pending)).toMatchObject({
          status: "completed",
          artifacts: [{ kind: "file", path: "src/main.ts" }],
        });
        expect(applied).toHaveBeenCalledOnce();
      }),
  );

  it.effect(
    "cancels downstream work and returns a structured result on timeout or upstream error",
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();
        const parentStop = yield* Deferred.make<void>();
        const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          ),
        );
        const { broker } = yield* setup({ api, cancelled: Deferred.await(parentStop) });
        const child = yield* broker.run(analysis, caller).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        yield* Deferred.succeed(parentStop, undefined);
        expect(yield* Fiber.join(child)).toMatchObject({
          status: "failed",
          error: { code: "cancelled" },
        });
        yield* Deferred.await(interrupted);
        const inTimeout = yield* Deferred.make<void>();
        const timeout = yield* setup({
          api: () => Deferred.succeed(inTimeout, undefined).pipe(Effect.andThen(Effect.never)),
        });
        const waiting = yield* timeout.broker
          .run({ ...analysis, governance: { timeout_ms: 1000 } }, caller)
          .pipe(Effect.forkChild);
        yield* Deferred.await(inTimeout);
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(waiting)).toMatchObject({
          status: "partial_timeout",
          error: { code: "timeout" },
        });
        const upstream = yield* setup({
          api: () => Effect.fail(expertError("upstream", "Model unavailable")),
        });
        expect(yield* upstream.broker.run(analysis, caller)).toMatchObject({
          status: "failed",
          error: { code: "upstream" },
        });
      }),
  );
});
