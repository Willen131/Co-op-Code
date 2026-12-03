import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ExpertDelegationEnvelope,
  type ExpertProfile,
} from "@coop-code/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as ByteSize from "effect/ByteSize";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as TestClock from "effect/testing/TestClock";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { FetchHttpClient } from "effect/http";
import { vi } from "vite-plus/test";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ExpertActivity from "./ExpertActivity.ts";
import * as ExpertContext from "./ExpertContext.ts";
import * as ExpertTurnBroker from "./ExpertTurnBroker.ts";
import * as OfficialResearch from "./officialResearch.ts";
import * as TextGenerators from "./TextGenerators.ts";
import { expertError } from "./expertErrors.ts";
import { delegationCredentialGuard } from "./delegationCredentialGuard.ts";
import { expertHandoff } from "./expertHandoff.ts";
import { hasMissingExpertReference } from "./expertReferences.ts";
import { requestExpertTurn, type ExpertAssistantTurn } from "./expertModelTurns.ts";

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
    summary: "There are still unsupported claims [source-6].",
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
  readonly delegate?: TextGenerators.TextGenerators["Service"]["delegate"];
  readonly credentialGuardMode?: "redact" | "block" | "minimal" | "off";
  readonly defaultSpecialist?: string;
  readonly model?: string;
  readonly maxContextChars?: number;
  readonly canWrite?: boolean;
  readonly reviewBeforeSend?: boolean;
  readonly approve?: ExpertActivity.ExpertParentTurn["approve"];
  readonly cancelled?: Effect.Effect<void>;
  readonly collectionState?: Effect.Effect<"active" | "cancelled" | "unavailable">;
  readonly workspaceReady?: Effect.Effect<void>;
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
    Effect.as(options.workspaceReady ?? Effect.void, {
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
            credentialGuardMode: options.credentialGuardMode ?? "block",
            enabled: true,
            target: { instanceId, model: profile.model },
            specialists: [
              {
                ...profile,
                model: options.model ?? profile.model,
                ...(options.reviewBeforeSend && { reviewBeforeSend: true }),
                ...(options.maxContextChars && { maxContextChars: options.maxContextChars }),
              },
            ],
            ...(options.defaultSpecialist === undefined
              ? {}
              : { defaultSpecialist: options.defaultSpecialist }),
            rule: "",
          },
        }),
        Layer.mock(TextGenerators.TextGenerators)({
          expertTurn: options.api,
          ...(options.delegate && { delegate: options.delegate }),
        }),
        Layer.succeed(ExpertContext.ExpertContext, { open }),
        Layer.succeed(ExpertActivity.ExpertActivity, {
          open: (scope) =>
            Effect.succeed({
              runId: RunId.make("parent-run"),
              threadId: scope.thread?.threadId ?? ThreadId.make("absent"),
              mayRequestEdits: options.canWrite ?? true,
              report,
              approve,
              cancelled: options.cancelled ?? Effect.never,
              collectionState: options.collectionState ?? Effect.succeed("active" as const),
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
  it.effect.each(["redact", "block", "minimal", "off"] as const)(
    "guards attached source, model-requested reads, replies and session snapshots in %s mode",
    (mode) =>
      Effect.gen(function* () {
        const token = "sk-synthetic123456789";
        const safe = mode === "redact" ? "<REDACTED>" : token;
        const api = vi
          .fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>()
          .mockReturnValueOnce(
            Effect.succeed(
              toolTurn({ id: "read", name: "read_file", arguments: '{"path":"more.md"}' }),
            ),
          )
          .mockReturnValue(Effect.succeed(assistant("Found " + token)));
        const { broker, read } = yield* setup({ api, credentialGuardMode: mode });
        read.mockImplementation(({ path }) =>
          Effect.succeed(
            path === "more.md" ? "Documentation " + token : "before\r\n" + token + "\r\nafter",
          ),
        );
        const result = yield* broker.run(
          { ...analysis, context_refs: [{ kind: "file", path: "auth.ts" }] },
          caller,
        );
        if (mode === "block") {
          expect(result.error?.code).toBe("blocked_secret");
          expect(api).not.toHaveBeenCalled();
          return;
        }
        expect(result.summary).toBe("Found " + safe);
        expect(api.mock.calls[0]?.[1].messages[0]).toMatchObject({
          text: expect.stringContaining("before\r\n" + safe + "\r\nafter"),
        });
        expect(api.mock.calls[1]?.[1].messages.at(-1)).toMatchObject({
          results: [{ content: "Documentation " + safe }],
        });
        const next = yield* broker.run(
          {
            routing: { session_mode: "retained", delegate_session_id: result.delegate_session_id! },
            task: { objective: "Review the source again" },
          },
          caller,
        );
        expect(next.status).toBe("completed");
        expect(api.mock.calls[2]?.[1].messages[0]).toMatchObject({
          text: expect.stringContaining("1\tbefore\r\n2\t" + safe + "\r\n3\tafter"),
        });
      }),
  );

  it.effect.each([true, false])(
    "requires an attachment-specific decision before sending sensitive content (approved=%s)",
    (approved) =>
      Effect.gen(function* () {
        const api = vi
          .fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>()
          .mockReturnValue(Effect.succeed(assistant("Done")));
        const { broker, approve, read } = yield* setup({
          api,
          credentialGuardMode: "off",
          approve: () => Effect.succeed(approved),
        });
        read.mockReturnValue(Effect.succeed("fixture"));
        const result = yield* broker.run(
          { ...analysis, context_refs: [{ kind: "file", path: ".env.local" }] },
          caller,
        );
        expect(approve).toHaveBeenCalledWith(
          ".env.local",
          "https://api.example.com",
          "attachment_approval",
        );
        expect(JSON.stringify(approve.mock.calls)).not.toContain("fixture");
        expect(api).toHaveBeenCalledTimes(approved ? 1 : 0);
        if (!approved) {
          expect(result.error?.code).toBe("cancelled");
          return;
        }
        expect(result.status).toBe("completed");
        expect(api.mock.calls[0]?.[1].messages[0]).toMatchObject({
          text: expect.stringContaining("fixture"),
        });
        const next = yield* broker.run(
          {
            routing: { session_mode: "retained", delegate_session_id: result.delegate_session_id! },
            task: { objective: "Continue" },
          },
          caller,
        );
        expect(next.error?.code).toBe("invalid_context");
        expect(api).toHaveBeenCalledTimes(1);
      }),
  );
  it.effect.each(["task", "url", "file", "tool", "argument", "result", "source"] as const)(
    "checks private content before use (%s)",
    (stage) =>
      Effect.gen(function* () {
        const marker = "fixture";
        const api = vi
          .fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>()
          .mockReturnValueOnce(
            Effect.succeed(
              stage === "result"
                ? {
                    ...assistant("ok"),
                    text: String.raw`{"status":"completed","summary":"fixt\u0075re"}`,
                  }
                : toolTurn({
                    id: "read",
                    name: "read_file",
                    arguments:
                      stage === "argument"
                        ? String.raw`{"path":"fixt\u0075re"}`
                        : '{"path":"file.ts"}',
                  }),
            ),
          )
          .mockReturnValue(Effect.succeed(assistant("ok")));
        const privateSource = "ordinary line\n".repeat(200) + marker;
        const read = vi.fn(() => Effect.succeed(privateSource));
        const { broker, report, approve, official } = yield* setup({
          api,
          reader: { read },
          maxContextChars: 2000,
        });
        official.mockImplementation((url) =>
          Effect.succeed({
            title: "Public page",
            url: url.href,
            excerpt: stage === "source" ? privateSource : "public",
          }),
        );
        const result = yield* broker.run(
          {
            ...analysis,
            task:
              stage === "task" || stage === "url" || stage === "source"
                ? {
                    purpose: "research",
                    objective: stage === "task" ? marker : "Research language",
                    official_urls: ["https://docs.python.org/" + (stage === "url" ? marker : "")],
                  }
                : analysis.task,
            ...(stage === "file" && { context_refs: [{ kind: "file", path: "file.ts" }] }),
          },
          caller,
        );
        expect(result.error?.code).toBe("blocked_secret");
        expect(JSON.stringify([result, report.mock.calls, approve.mock.calls])).not.toContain(
          marker,
        );
        expect(api).toHaveBeenCalledTimes(["tool", "argument", "result"].includes(stage) ? 1 : 0);
        expect(official).toHaveBeenCalledTimes(stage === "source" ? 1 : 0);
        expect(read).toHaveBeenCalledTimes(stage === "file" || stage === "tool" ? 1 : 0);
        if (stage === "source") {
          official.mockImplementation((url) =>
            Effect.succeed({ url: url.href, title: "Public", excerpt: "Public evidence" }),
          );
          api.mockReset().mockReturnValue(Effect.succeed(assistant("Checked.")));
          const follow = yield* broker.run(
            {
              routing: { delegate_session_id: result.delegate_session_id! },
              task: { objective: "Research language", official_urls: ["https://docs.python.org/"] },
            },
            caller,
          );
          expect(follow.error).toBeUndefined();
          expect(official).toHaveBeenCalledTimes(2);
          expect(JSON.stringify(follow)).not.toContain(marker);
        }
      }),
  );

  it.effect.each(["recover", "twice", "permanent", "deadline", "cancelled"] as const)(
    "retries transient model requests once within the original deadline (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const attempted = yield* Deferred.make<void>();
        const cancel = yield* Deferred.make<void>();
        const failure = expertError("upstream", "Model request failed", scenario !== "permanent");
        const api = vi
          .fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>()
          .mockReturnValueOnce(
            Deferred.succeed(attempted, undefined).pipe(Effect.andThen(Effect.fail(failure))),
          )
          .mockReturnValue(
            scenario === "twice" ? Effect.fail(failure) : Effect.succeed(assistant("Recovered.")),
          );
        const { broker } = yield* setup({ api, cancelled: Deferred.await(cancel) });
        const fiber = yield* broker
          .run(
            {
              ...analysis,
              governance: {
                timeout_ms: scenario === "deadline" ? 1000 : 10_000,
              },
            },
            caller,
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(attempted);
        if (scenario === "cancelled") yield* Deferred.succeed(cancel, undefined);
        yield* TestClock.adjust(250);
        const result = yield* Fiber.join(fiber);
        expect(api).toHaveBeenCalledTimes(scenario === "recover" || scenario === "twice" ? 2 : 1);
        if (scenario === "recover") {
          expect(result.status).toBe("completed");
          expect(result.next_action_hint).toBeUndefined();
        } else {
          expect(result.error?.code).toBe(scenario === "cancelled" ? "cancelled" : "upstream");
          expect(result.next_action_hint).toBeTruthy();
        }
      }),
  );

  it.effect("bounds the serialized handoff after verifying the original quotation", () =>
    Effect.gen(function* () {
      const quote = "A verified sentence at the end.";
      const { broker, official } = yield* setup({
        api: () =>
          Effect.succeed({
            ...verifiedReply,
            text: JSON.stringify({
              status: "completed",
              summary: '"'.repeat(2400),
              claims: [{ statement: "Verified.", support: [{ source_id: "source-1", quote }] }],
              open_questions: ["What follows?"],
              artifacts: [{ kind: "patch", path: "main.ts", patch: "x".repeat(4000) }],
            }),
          }),
      });
      official.mockImplementation((url) =>
        Effect.succeed({
          url: url.href,
          title: "Python releases",
          excerpt: "x".repeat(1500) + quote,
        }),
      );
      const result = yield* broker.run(research, caller);
      expect(JSON.stringify(result).length).toBeLessThanOrEqual(4000);
      expect(result).toMatchObject({
        status: "completed",
        sources: [{ id: "source-1", excerpt: quote }],
        claims: [{ statement: "Verified.", source_ids: ["source-1"] }],
        open_questions: ["What follows?"],
      });
    }),
  );

  it.effect.each(["retryable after downgrade", "deadline"] as const)(
    "shares the transport retry and original deadline for output limits: %s",
    (scenario) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = Promise.withResolvers<Response>();
        const transport = vi
          .fn<typeof fetch>()
          .mockImplementationOnce(() => {
            Deferred.doneUnsafe(entered, Effect.void);
            return release.promise;
          })
          .mockResolvedValueOnce(new Response(null, { status: 503 }));
        const { broker } = yield* setup({
          api: (_, input) =>
            requestExpertTurn(
              { baseUrl: "https://gateway.invalid", apiKey: "", label: "Test" },
              "openaiCompatible",
              input,
            ).pipe(
              Effect.provide(FetchHttpClient.layer),
              Effect.provideService(FetchHttpClient.Fetch, transport),
            ),
        });
        const pending = yield* broker
          .run(
            {
              ...analysis,
              governance: { timeout_ms: 5000 },
            },
            caller,
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        if (scenario === "deadline") yield* TestClock.adjust(3001);
        release.resolve(new Response("max_tokens must be <= 2048", { status: 400 }));
        const result = yield* Fiber.join(pending);
        expect(result.error?.message).toContain(scenario === "deadline" ? "HTTP 400" : "HTTP 503");
        expect(transport).toHaveBeenCalledTimes(scenario === "deadline" ? 1 : 2);
      }),
  );

  it.effect("returns both read sources after the model transport exhausts its retry", () =>
    Effect.gen(function* () {
      const firstFailure = yield* Deferred.make<void>();
      const transport = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response("data: [DONE]\n\n", {
            headers: { "content-type": "text/event-stream" },
          }),
        )
        .mockRejectedValueOnce(
          new TypeError("fetch failed", {
            cause: Object.assign(new Error(), { code: "UND_ERR_CONNECT_TIMEOUT" }),
          }),
        );
      const { broker, official } = yield* setup({
        api: (_, input) =>
          requestExpertTurn(
            { baseUrl: "https://example.invalid", apiKey: "", label: "Test" },
            "openaiCompatible",
            input,
          ).pipe(
            Effect.provide(FetchHttpClient.layer),
            Effect.provideService(FetchHttpClient.Fetch, transport),
            Effect.tapError(() => Deferred.succeed(firstFailure, undefined)),
          ),
      });
      const urls = ["https://www.python.org/a", "https://www.python.org/b"];
      const pending = yield* broker
        .run(
          {
            ...research,
            task: { ...research.task, official_urls: urls },
          },
          caller,
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(firstFailure);
      yield* TestClock.adjust(250);
      const result = yield* Fiber.join(pending);
      expect(result.error).toMatchObject({
        code: "upstream",
        message: expect.stringContaining("transport_error"),
      });
      expect(result.sources.map((s) => s.url)).toEqual(urls);
      expect(official).toHaveBeenCalledTimes(2);
      expect(transport).toHaveBeenCalledTimes(2);
    }),
  );

  const pathHeaders = "--- a/notes [source-8]\n+++ b/notes [source-8]";
  const headerLikeBody = "--- previous\n+++ See [source-99] for details.";
  const firstFile = pathHeaders + "\n@@ -0,0 +1 @@\n+See [source-1].\n\\ No newline at end of file";
  it.each([
    ["header-shaped body", pathHeaders + "\n@@ -1 +1 @@\n" + headerLikeBody, true],
    ["later hunk", firstFile + "\n@@ -4,2 +5,2 @@\n context\n" + headerLikeBody, true],
    [
      "traditional file boundary",
      firstFile + "\n" + pathHeaders + '\n@@ -1 +0,0 @@\n-const tag = "[source-9]";',
      false,
    ],
    [
      "next Git file",
      firstFile + "\ndiff --git a/x b/y\nrename from x [source-8]\nrename to y [source-8]",
      false,
    ],
    ["truncated hunk", pathHeaders + "\n@@ -1,4 +1,4 @@\n" + headerLikeBody, true],
    ["truncated literal", pathHeaders + '\n@@ -1,4 +1,4 @@\n+const tag = "[source-9]";', false],
    ["invalid range", "@@ -? +? @@\n" + headerLikeBody, true],
    ["unframed fragment", headerLikeBody, true],
    ["unexpected trailing body", firstFile + "\n" + headerLikeBody, true],
    [
      "quoted code then prose",
      '@@ -1 +1 @@\n-const tag = "[source-9]";\n+// See [source-99].',
      true,
    ],
    ["section heading", "@@ -1 +1 @@ Heading [source-99]\n-old\n+new", false],
    ["same-side code span", "@@ -0,0 +1,3 @@\n+``example `\n+[source-99]\n+``", false],
    ["different delimiter lengths", "@@ -0,0 +1 @@\n+See `open [source-99] close``.", true],
    ["opposite-side code span", "@@ -1 +1 @@\n-old `open\n+See [source-99] before `.", true],
    ["truncated Git file header", "diff --git a/x b/x\n--- a/notes [source-8]", false],
    ["truncated path pair", pathHeaders, false],
  ] as const)("distinguishes patch metadata from %s", (_, patch, missing) => {
    expect(hasMissingExpertReference(patch, (id) => id === "source-1", "patch")).toBe(missing);
  });

  it.each(["missing", "evicted", "present"] as const)(
    "keeps literal quotes and patches intact when a referenced source is %s",
    (scenario) => {
      const literal =
        'Read lib/source-7.txt. Set tag = "[source-8]"; use table[n], table[42], table[S1], table[S99], and table[source-9] from [source-1].';
      const crossReference = "See [source-3] for the complete rule.";
      const source = (id: string, excerpt: string) => ({
        id,
        excerpt,
        title: "Rule",
        url: "https://example.org/rule",
        type: "official" as const,
      });
      const sources = [source("source-1", literal), source("source-2", crossReference)];
      if (scenario !== "missing") {
        sources.push({
          ...source("source-3", "Complete rule."),
          url: "https://example.org/" + (scenario === "evicted" ? "a".repeat(1950) : "c"),
        });
      }
      const path = "source-7.ts [source-8]";
      const patch = (text: string) => `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${text}\n`;
      const result = expertHandoff({
        status: "completed",
        delegate_run_id: "run",
        delegate_session_id: null,
        specialist_used: null,
        summary: scenario === "evicted" ? "a".repeat(2400) : "Rules.",
        open_questions: ["Read source-7.txt and `source-8`, then check source-99."],
        sources,
        claims: sources.slice(0, 2).map(({ id }) => ({ statement: "Rule.", source_ids: [id] })),
        artifacts: [literal, crossReference].map((text) => ({
          kind: "patch",
          path,
          patch: patch(text),
        })),
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cached_tokens: 0,
          latency_ms: 0,
          tool_rounds: 0,
        },
      });
      expect(result.sources.some((s) => s.id === "source-3")).toBe(scenario === "present");
      expect(result.sources[0]?.excerpt).toBe(literal);
      expect(result.artifacts[0]?.patch).toBe(patch(literal));
      expect(result.open_questions).toContain(
        "Read source-7.txt and `source-8`, then check uncited.",
      );
      if (scenario === "present") {
        expect(result.sources[1]?.excerpt).toBe(crossReference);
        expect(result.artifacts[1]?.patch).toBe(patch(crossReference));
        expect(result.claims).toHaveLength(2);
      } else {
        expect({ excerpt: result.sources[1]?.excerpt, patch: result.artifacts[1]?.patch }).toEqual({
          excerpt: "",
          patch: undefined,
        });
        expect(result.claims.map((claim) => claim.source_ids)).toEqual([["source-1"]]);
        expect(result.artifacts[1]).toMatchObject({ kind: "code_location", path });
        expect(result.status).toBe("needs_clarification");
      }
      expect(JSON.stringify(result).length).toBeLessThanOrEqual(4000);
    },
  );

  it.effect("retains a cited official URL intact when a claim has two oversized sources", () =>
    Effect.gen(function* () {
      const urls = ["a", "b"].map((letter) => "https://www.python.org/" + letter.repeat(1950));
      const api = () =>
        Effect.succeed({
          ...verifiedReply,
          text: JSON.stringify({
            status: "completed",
            summary: "Read source-7.txt for the release [source-1] [source-2].",
            open_questions: ["Compare source-1 and source-2 against source-99."],
            claims: [
              {
                statement: "Python was released.",
                support: ["source-1", "source-2"].map((source_id) => ({
                  source_id,
                  quote: officialExcerpt,
                })),
              },
            ],
          }),
        });
      const { broker } = yield* setup({ api });
      const result = yield* broker.run(
        {
          ...research,
          task: {
            purpose: "research",
            objective: "Verify these two pages.",
            official_urls: urls,
          },
        },
        caller,
      );
      expect(result.status).toBe("completed");
      expect(result.sources).toHaveLength(1);
      expect(urls).toContain(result.sources[0]?.url);
      expect(result.open_questions.join(" ").match(/source-\d+/gu)).toEqual([
        result.sources[0]?.id,
      ]);
      expect(result.summary).toContain("Read source-7.txt");
      expect(result.summary.match(/\[source-\d+\]/gu)).toEqual([`[${result.sources[0]?.id}]`]);
      expect(result.claims[0]?.source_ids).toEqual([result.sources[0]?.id]);
      expect(JSON.stringify(result).length).toBeLessThanOrEqual(4000);
    }),
  );

  it.effect.each([
    "correct",
    "twice",
    "syntax",
    "unknown",
    "denied",
    "secret",
    "last-round",
  ] as const)("bounds corrections to model tool argument shapes (%s)", (scenario) =>
    Effect.gen(function* () {
      const call = (args: string) =>
        Effect.succeed(toolTurn({ id: "read", name: "read_file", arguments: args }));
      const invalid =
        scenario === "syntax"
          ? '{"path":'
          : scenario === "unknown"
            ? '{"path":"src/main.ts","start_line":4}'
            : '{"filename":"do-not-echo"}';
      const valid = '{"path":"src/main.ts","lines":{"start":1,"end":2}}';
      const api = vi
        .fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>()
        .mockReturnValueOnce(
          call(
            scenario === "denied"
              ? valid
              : scenario === "secret"
                ? '{"unexpected":"sk-1234567890abcdefghijk"}'
                : invalid,
          ),
        )
        .mockImplementationOnce((_, { messages }) => {
          expect(messages.at(-1)).toMatchObject({
            role: "tools",
            results: [{ content: expect.stringContaining("lines") }],
          });
          expect(messages.at(-2)).toMatchObject({
            role: "assistant",
            calls: [{ arguments: "{}" }],
          });
          expect(JSON.stringify(messages)).not.toContain("do-not-echo");
          return call(scenario === "twice" ? invalid : valid);
        })
        .mockReturnValueOnce(Effect.succeed(assistant("Read.")));
      const read = vi.fn<ExpertContext.ExpertContextReader["read"]>(() =>
        scenario === "denied"
          ? Effect.fail(expertError("invalid_context", "The path is outside the workspace."))
          : Effect.succeed("allowed"),
      );
      const { broker } = yield* setup({ api, reader: { read } });
      const result = yield* broker.run(
        { ...analysis, governance: { max_tool_rounds: scenario === "last-round" ? 1 : 4 } },
        caller,
      );
      if (["correct", "syntax", "unknown"].includes(scenario)) {
        expect(result).toMatchObject({ status: "completed", usage: { tool_rounds: 2 } });
        expect(read).toHaveBeenCalledTimes(1);
      } else {
        expect(result.error?.code).toBe(
          scenario === "secret" ? "blocked_secret" : "invalid_context",
        );
        expect(api).toHaveBeenCalledTimes(scenario === "twice" ? 2 : 1);
        expect(read).toHaveBeenCalledTimes(scenario === "denied" ? 1 : 0);
        if (scenario === "twice" || scenario === "last-round")
          expect(result.error?.message).toContain("read_file");
        if (scenario === "last-round") expect(result.next_action_hint).toContain("max_tool_rounds");
        if (scenario === "secret") expect(result.next_action_hint).toContain("locally");
      }
    }),
  );

  it.effect(
    "attaches all 200 requested lines within 16000 characters and avoids echoing a redundant read",
    () =>
      Effect.gen(function* () {
        const path = "src/main.ts";
        const contents = Array.from(
          { length: 400 },
          (_, i) => "export const value" + i + ' = "' + "x".repeat(40) + '";',
        ).join("\n");
        const attached = contents.split("\n").slice(0, 200).join("\n");
        const api = vi
          .fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>()
          .mockReturnValueOnce(
            Effect.succeed(
              toolTurn({ id: "again", name: "read_file", arguments: JSON.stringify({ path }) }),
            ),
          )
          .mockReturnValueOnce(Effect.succeed(assistant("Done.")));
        const { broker } = yield* setup({
          api,
          reader: ExpertContext.makeExpertFileReader((relativePath) =>
            Effect.succeed({ relativePath, contents, truncated: false }),
          ),
        });
        const result = yield* broker.run(
          {
            ...analysis,
            context_refs: [{ kind: "file", path, lines: { start: 1, end: 200 } }],
            governance: { max_context_chars: 16000 },
          },
          caller,
        );
        expect(result.status).toBe("completed");
        expect(api.mock.calls[0]?.[1].messages[0]).toMatchObject({
          text: expect.stringContaining("src/main.ts (lines 1-200)"),
        });
        expect(api.mock.calls[0]?.[1].messages[0]).toMatchObject({
          text: expect.stringContaining(attached),
        });
        expect(api.mock.calls[1]?.[1].messages.at(-1)).toMatchObject({
          role: "tools",
          results: [{ content: expect.stringContaining("already attached") }],
        });
      }),
  );

  it.effect.each(["line-range", "file-size", "blocked_secret"] as const)(
    "returns a specific recovery hint for %s before contacting an expert",
    (boundary) =>
      Effect.gen(function* () {
        const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>();
        const reader = ExpertContext.makeExpertFileReader(
          (relativePath) =>
            Effect.succeed({
              relativePath,
              contents: boundary === "blocked_secret" ? "safe\nsk-1234567890abcdefghijk" : "safe",
              truncated: boundary === "file-size",
            }),
          delegationCredentialGuard("block"),
        );
        const { broker } = yield* setup({ api, reader });
        const result = yield* broker.run(
          {
            ...analysis,
            context_refs: [
              {
                kind: "file",
                path: "src/main.ts",
                lines: { start: 1, end: boundary === "line-range" ? 1002 : 1 },
              },
            ],
          },
          caller,
        );
        expect(result.status).toBe("failed");
        expect(result.error?.code).toBe(
          boundary === "blocked_secret" ? "blocked_secret" : "invalid_context",
        );
        expect(result.next_action_hint).toContain(
          boundary === "line-range"
            ? "1000 lines"
            : boundary === "file-size"
              ? "1 MiB"
              : "do not retry with another expert",
        );
        expect(api).not.toHaveBeenCalled();
      }),
  );

  it.effect.each([true, false])("sends the reviewed context only on acceptance (%s)", (accepted) =>
    Effect.gen(function* () {
      const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
        Effect.succeed(assistant("Reviewed.")),
      );
      const { broker } = yield* setup({
        api,
        reviewBeforeSend: true,
        approve: (_target, preview, kind) => {
          expect(kind).toBe("context_approval");
          expect(preview).toMatch(
            /^Context: \d+ chars; files: 0; diffs: 0; history: 0; images: 0; sources: 0\.$/u,
          );
          expect(api).not.toHaveBeenCalled();
          return Effect.succeed(accepted);
        },
      });
      const result = yield* broker.run(analysis, caller);
      expect(api).toHaveBeenCalledTimes(accepted ? 1 : 0);
      expect(result.status).toBe(accepted ? "completed" : "failed");
    }),
  );

  it.effect(
    "distinguishes two research questions sent to the same expert without copying their briefs",
    () =>
      Effect.gen(function* () {
        const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
          Effect.succeed(verifiedReply),
        );
        const { broker, report } = yield* setup({ api });
        const labels = [];
        for (const task of [
          {
            ...research.task,
            display_title: "核对 GLM 推理档位",
            objective: "Verify the supported levels in the official documentation.",
          },
          { ...research.task, objective: "检查恢复请求格式。仅使用给定的官方文档核实细节。" },
        ]) {
          yield* broker.run({ ...research, task }, caller);
          labels.push(report.mock.calls.at(-1)?.[1]);
        }
        expect(JSON.stringify(api.mock.calls[0]?.[1].messages)).not.toContain("display_title");
        expect(labels).toEqual(
          ["核对 GLM 推理档位", "检查恢复请求格式"].map((title) => ({
            title,
            expertTitle: title,
            expertPurpose: "research",
            expertModel: profile.model,
          })),
        );
      }),
  );

  it.effect.each([
    "Check /private/report",
    "Inspect C:\\Users\\example",
    "Inspect config.json",
    "Check https://example.org/?session=private",
    "Review `read_file()`",
    "Verify sk-1234567890abcdefghijk",
    "Use password hunter-two",
    "Inspect fixture",
    "x".repeat(65),
  ])("falls back to a purpose for unsafe activity text (%s)", (display_title) =>
    Effect.gen(function* () {
      const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
        Effect.succeed(assistant("Reviewed.")),
      );
      const { broker, report } = yield* setup({ api });
      const result = yield* broker.run(
        {
          ...analysis,
          task: {
            ...analysis.task,
            display_title,
            objective: "Inspect /private/report and verify its contents.",
          },
        },
        caller,
      );
      expect(result.status).toBe("completed");
      expect(report.mock.calls.at(-1)?.[1]).toEqual({
        title: "Analyze material",
        expertPurpose: "analysis",
        expertModel: profile.model,
      });
      expect(JSON.stringify(api.mock.calls[0]?.[1].messages)).not.toContain("display_title");
    }),
  );

  it.effect.each(["/models/private/local", "sk-1234567890abcdefghijk"])(
    "withholds an unsafe configured model from activity labels (%s)",
    (model) =>
      Effect.gen(function* () {
        const { broker, report } = yield* setup({
          model,
          api: () => Effect.succeed(assistant("Reviewed.")),
        });
        yield* broker.run(analysis, caller);
        expect(report.mock.calls.at(-1)?.[1]).toEqual({
          title: "Compare the alternatives",
          expertTitle: "Compare the alternatives",
          expertPurpose: "analysis",
        });
      }),
  );

  it.effect(
    "keeps credential-like provider metadata and summaries out of the handoff and activity",
    () =>
      Effect.gen(function* () {
        const marker = "Bearer audit-marker";
        const api = vi
          .fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>()
          .mockReturnValueOnce(Effect.succeed({ ...assistant("Reviewed."), model: marker }))
          .mockReturnValueOnce(Effect.succeed(assistant(marker)));
        const { broker, report } = yield* setup({ api });
        const metadata = yield* broker.run(analysis, caller);
        expect(metadata.specialist_used?.model === profile.model).toBe(true);
        const rejected = yield* broker.run(analysis, caller);
        expect(rejected.error?.code).toBe("blocked_secret");
        expect(JSON.stringify([metadata, rejected, report.mock.calls]).includes(marker)).toBe(
          false,
        );
      }),
  );

  it.effect.each([
    "canonical",
    "escaped slash",
    "unicode quote",
    "adjacent credential",
    "repeat read",
  ] as const)("checks quoted approved source in a structured reply (%s)", (encoding) =>
    Effect.gen(function* () {
      const first =
        'export const copperValue = "COPPER17";\nexport interface Settings { readonly apiKey: TextGeneratorConfig["apiKey"]; }';
      const second =
        String.raw`export const detector = /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/u;` +
        "\nexport const cadence = 7;";
      const summary = first + "\n" + second;
      const reply = assistant(
        encoding === "adjacent credential" ? summary + "\nBearer audit-marker" : summary,
      );
      let text = reply.text;
      if (encoding === "escaped slash" || encoding === "adjacent credential")
        text = text.replaceAll("/", "\\/");
      if (encoding === "unicode quote") text = text.replaceAll('\\"', "\\u0022");
      const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
        Effect.succeed({ ...reply, text }),
      );
      const { broker, read } = yield* setup({ api });
      read.mockImplementation(({ path }) => Effect.succeed(path === "first.ts" ? first : second));
      if (encoding === "repeat read")
        api.mockReturnValueOnce(
          Effect.succeed(
            toolTurn({
              id: "again",
              name: "read_file",
              arguments: JSON.stringify({ path: "second.ts", lines: { start: 2, end: 3 } }),
            }),
          ),
        );
      const result = yield* broker.run(
        {
          ...analysis,
          task: {
            ...analysis.task,
            objective:
              "Identify the value in first.ts and the matching rule in second.ts. Name both paths and line numbers.",
          },
          context_refs: ["first.ts", "second.ts"].map((path) => ({
            kind: "file",
            path,
            lines: { start: 2, end: 3 },
          })),
        },
        caller,
      );
      expect(api).toHaveBeenCalledTimes(encoding === "repeat read" ? 2 : 1);
      if (encoding === "repeat read")
        expect(api.mock.calls[1]?.[1].messages.at(-1)).toMatchObject({
          role: "tools",
          results: [{ content: expect.stringContaining("already attached") }],
        });
      const message = api.mock.calls[0]?.[1].messages[0];
      expect(message).toMatchObject({ text: expect.stringContaining(first) });
      expect(message).toMatchObject({ text: expect.stringContaining(second) });
      if (encoding === "adjacent credential") expect(result.error?.code).toBe("blocked_secret");
      else expect(result).toMatchObject({ status: "completed", summary });
    }),
  );

  it.effect("does not record nested summaries from invalid streamed replies", () =>
    Effect.gen(function* () {
      const marker = "Unvalidated draft";
      const frame = {
        choices: [
          {
            delta: { content: JSON.stringify({ nested: { summary: marker } }) },
            finish_reason: "stop",
          },
        ],
      };
      const { broker, report } = yield* setup({
        api: (_, input) =>
          requestExpertTurn(
            { baseUrl: "https://gateway.invalid", apiKey: "fixture", label: "Test" },
            "openaiCompatible",
            input,
          ).pipe(
            Effect.provide(FetchHttpClient.layer),
            Effect.provideService(
              FetchHttpClient.Fetch,
              async () =>
                new Response("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n", {
                  headers: { "content-type": "text/event-stream" },
                }),
            ),
          ),
      });
      const result = yield* broker.run(analysis, caller);
      expect(result.error?.code).toBe("invalid_result");
      expect(JSON.stringify(report.mock.calls)).not.toContain(marker);
    }),
  );

  it.effect("uses the default named expert and assembles its authorized context", () =>
    Effect.gen(function* () {
      const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
        Effect.succeed(assistant("Reviewed.")),
      );
      const { broker, read, diff, image, history, report } = yield* setup({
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
      const labels = report.mock.calls
        .filter(([event]) => event.kind !== "context_preview")
        .map(([, label]) => label);
      expect(new Set(labels)).toEqual(
        new Set([
          {
            title: "Compare the alternatives",
            expertTitle: "Compare the alternatives",
            expertPurpose: "review_changes",
            expertModel: profile.model,
          },
        ]),
      );
      const preview = report.mock.calls.find(([event]) => event.kind === "context_preview")?.[0]
        .text;
      expect(preview).toMatch(
        /^Context: \d+ chars; files: 1; diffs: 1; history: 1; images: 1; sources: 0\. Requested lines: 4-6\.$/u,
      );
      expect(api.mock.calls[0]?.[1].messages[0]).toMatchObject({
        text: expect.stringContaining("export const audited = true;"),
        images: [{ mediaType: "image/png", data: "YWJj" }],
      });
    }),
  );

  it.effect("replays checked source after a failed turn and replaces overlapping references", () =>
    Effect.gen(function* () {
      const api = vi
        .fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
          Effect.succeed(assistant("Reviewed.")),
        )
        .mockReturnValueOnce(Effect.fail(expertError("upstream", "Upstream unavailable.")));
      const { broker, read, approve } = yield* setup({
        api,
        reviewBeforeSend: true,
        approve: () => Effect.succeed(true),
      });
      const ref = { kind: "file", path: "a.ts", lines: { start: 7, end: 8 } } as const;
      read
        .mockReturnValueOnce(Effect.succeed("old line\nsecond line"))
        .mockReturnValueOnce(Effect.succeed("other file"))
        .mockReturnValueOnce(Effect.succeed("disjoint range"))
        .mockReturnValueOnce(Effect.succeed("updated line"));
      const first = yield* broker.run(
        {
          ...analysis,
          context_refs: [
            ref,
            { kind: "file", path: "b.ts" },
            { ...ref, lines: { start: 20, end: 20 } },
          ],
        },
        caller,
      );
      expect(first.error?.code).toBe("upstream");
      expect(first.next_action_hint).not.toMatch(/reattach/i);
      const follow = {
        routing: { delegate_session_id: first.delegate_session_id! },
        task: { objective: "Locate the change." },
      };
      expect((yield* broker.run(follow, caller)).status).toBe("completed");
      const replay = api.mock.calls[1]?.[1].messages[0];
      if (replay?.role !== "user") throw new Error("Expected retained source");
      expect(replay.text).toContain("7\told line\n8\tsecond line");
      expect(replay.text).toContain("1\tother file");
      expect(read).toHaveBeenCalledTimes(3);
      expect(approve.mock.calls[1]?.[1]).toContain("files: 3");
      expect(
        (yield* broker.run(
          {
            ...follow,
            context_refs: [{ ...ref, lines: { start: 8, end: 8 } }],
          },
          caller,
        )).status,
      ).toBe("completed");
      expect((yield* broker.run(follow, caller)).status).toBe("completed");
      for (const [, request] of api.mock.calls.slice(2)) {
        const message = request.messages[0];
        if (message?.role !== "user") throw new Error("Expected merged source");
        expect(message.text).not.toContain("second line");
        expect(message.text.split("updated line")).toHaveLength(2);
        expect(message.text).toContain("1\tother file");
        expect(message.text).toContain("20\tdisjoint range");
      }
      expect(read).toHaveBeenCalledTimes(4);
    }),
  );

  it.effect("replays the approved mixed context and refreshes only matching sources", () =>
    Effect.gen(function* () {
      const api = vi
        .fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
          Effect.succeed(assistant("Reviewed.")),
        )
        .mockReturnValueOnce(Effect.fail(expertError("upstream", "Model unavailable.")));
      const { broker, diff, history, image } = yield* setup({ api });
      diff
        .mockReturnValueOnce(Effect.succeed("-old value\n+first value"))
        .mockReturnValueOnce(Effect.succeed("separate diff"))
        .mockReturnValueOnce(Effect.succeed("updated diff"));
      const changed = { kind: "git_diff", paths: ["a.ts", "b.ts"] } as const;
      const first = yield* broker.run(
        {
          ...analysis,
          context_refs: [
            changed,
            { kind: "git_diff", paths: ["other.ts"] },
            { kind: "parent_history", parent_history_mode: "recent" },
            { kind: "file", path: "a.ts" },
            { kind: "image", path: "ui.png" },
          ],
        },
        caller,
      );
      expect(first.error?.code).toBe("upstream");
      const follow = {
        routing: { delegate_session_id: first.delegate_session_id! },
        task: { objective: "Use the earlier evidence." },
      };
      expect((yield* broker.run(follow, caller)).status).toBe("completed");
      expect(
        (yield* broker.run(
          {
            ...follow,
            context_refs: [{ ...changed, paths: ["b.ts", "a.ts"] }],
          },
          caller,
        )).status,
      ).toBe("completed");
      for (const [index, [, request]] of api.mock.calls.slice(1).entries()) {
        const message = request.messages[0];
        if (message?.role !== "user") throw new Error("Expected prior references");
        expect(message.text).toContain("1\texport const audited");
        expect(message.text).toContain("Reference parent_history:\nUser asked for a review");
        expect(message.text).toContain("Reference git_diff:\nseparate diff");
        expect(message.text).toContain(index === 0 ? "-old value\n+first value" : "updated diff");
        if (index === 1) expect(message.text).not.toContain("first value");
        expect(message.images).toEqual([{ mediaType: "image/png", data: "YWJj" }]);
      }
      expect(diff).toHaveBeenCalledTimes(3);
      expect(history).toHaveBeenCalledOnce();
      expect(image).toHaveBeenCalledOnce();
    }),
  );

  it.effect.each(["large diff", "large image", "truncated", "declined", "secret"] as const)(
    "requires explicit reattachment of unavailable workspace context (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
          Effect.succeed(assistant("Reviewed.")),
        );
        const { broker, read, diff, image, approve } = yield* setup({
          api,
          maxContextChars: scenario === "truncated" ? 2000 : 48_000,
          reviewBeforeSend: true,
          approve: () => Effect.succeed(true),
        });
        const file = { kind: "file", path: "a.ts" } as const;
        const extra =
          scenario === "large diff"
            ? ({ kind: "git_diff", paths: ["a.ts"] } as const)
            : scenario === "large image"
              ? ({ kind: "image", path: "view.png" } as const)
              : undefined;
        const refs = extra ? [file, extra] : [file];
        if (scenario === "large diff") {
          diff.mockReturnValueOnce(Effect.succeed("x".repeat(15_000)));
          api.mockReturnValueOnce(Effect.fail(expertError("upstream", "Gateway unavailable.")));
        }
        if (scenario === "large image")
          image.mockReturnValueOnce(
            Effect.succeed({
              mediaType: "image/png",
              data: "YWJj".repeat(80_000),
            }),
          );
        if (scenario === "declined") approve.mockReturnValueOnce(Effect.succeed(false));
        if (scenario === "truncated") read.mockReturnValueOnce(Effect.succeed("x".repeat(2100)));
        if (scenario === "secret") read.mockReturnValueOnce(Effect.succeed("fixture"));
        const first = yield* broker.run({ ...analysis, context_refs: refs }, caller);
        expect(first.status).toBe(
          ["declined", "secret", "large diff"].includes(scenario) ? "failed" : "completed",
        );
        if (first.status === "completed") expect(first.next_action_hint).toMatch(/reattach/i);
        if (scenario === "large diff") {
          expect(first.error?.message).toBe("Gateway unavailable.");
          expect(first.next_action_hint).toMatch(/unresolved upstream failure.*reattach/i);
        }
        const calls = api.mock.calls.length;
        const follow = {
          routing: { delegate_session_id: first.delegate_session_id! },
          task: { objective: "Review the prior material." },
        };
        const missing = yield* broker.run(
          {
            ...follow,
            context_refs: [{ kind: "parent_history", parent_history_mode: "recent" }],
          },
          caller,
        );
        expect(missing.error?.code).toBe("invalid_context");
        expect(missing.next_action_hint).toMatch(/reattach/i);
        expect(api).toHaveBeenCalledTimes(calls);
        const next = yield* broker.run(
          {
            ...follow,
            context_refs: extra ? [extra] : [file],
          },
          caller,
        );
        expect(next.status).toBe("completed");
        expect(api.mock.calls.at(-1)?.[1].messages[0]).toMatchObject({
          text: expect.stringContaining("export const audited"),
        });
        expect(read).toHaveBeenCalledTimes(extra ? 1 : 2);
      }),
  );

  it.effect("includes reattachment in the first exhausted truncation receipt", () =>
    Effect.gen(function* () {
      const transport = vi.fn<typeof fetch>(async () =>
        Response.json({
          choices: [{ message: { content: "Unfinished draft" }, finish_reason: "length" }],
        }),
      );
      const { broker, diff } = yield* setup({
        api: (_, input) =>
          requestExpertTurn(
            { baseUrl: "https://gateway.invalid", apiKey: "", label: "Test" },
            "openaiCompatible",
            input,
          ).pipe(
            Effect.provide(FetchHttpClient.layer),
            Effect.provideService(FetchHttpClient.Fetch, transport),
          ),
      });
      diff.mockReturnValueOnce(Effect.succeed("x".repeat(15_000)));
      const first = yield* broker.run(
        { ...analysis, context_refs: [{ kind: "git_diff" }] },
        caller,
      );
      expect(first.error?.message).toContain("finish=length");
      expect(first.next_action_hint).toMatch(/do not delegate this gap again.*reattach/i);
      expect(transport).toHaveBeenCalledTimes(2);
    }),
  );

  it.effect.each(["key", "workspace permission"] as const)(
    "revalidates the configured %s before replaying source",
    (change) =>
      Effect.gen(function* () {
        const generator = {
          kind: "openaiCompatible" as const,
          baseUrl: "https://api.example.com",
          apiKey: "first-key",
        };
        const settings = yield* ServerSettings.ServerSettingsService.pipe(
          Effect.provide(
            ServerSettings.layerTest({
              textGenerators: { [instanceId]: generator },
              apiDelegation: { enabled: true, specialists: [profile] },
            }),
          ),
        );
        using _settings = vi
          .spyOn(ServerSettings, "layerTest")
          .mockReturnValue(Layer.succeed(ServerSettings.ServerSettingsService, settings));
        const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
          Effect.succeed(assistant("Reviewed.")),
        );
        const { broker, read } = yield* setup({ api });
        const first = yield* broker.run(
          {
            ...analysis,
            context_refs: [{ kind: "file", path: "a.ts" }],
            governance: { allowed_tools: [] },
          },
          caller,
        );
        expect(first.status).toBe("completed");
        yield* settings.updateSettings(
          change === "key"
            ? {
                textGenerators: {
                  [instanceId]: { ...generator, enabled: true, apiKey: "audited" },
                },
              }
            : { apiDelegation: { specialists: [{ ...profile, allowWorkspaceContext: false }] } },
        );
        const result = yield* broker.run(
          {
            routing: { delegate_session_id: first.delegate_session_id! },
            task: { objective: "Review again." },
          },
          caller,
        );
        expect(result.error?.code).toBe(
          change === "key" ? "session_unavailable" : "capability_denied",
        );
        expect(JSON.stringify(result)).not.toContain("audited");
        expect(api).toHaveBeenCalledOnce();
        expect(read).toHaveBeenCalledOnce();
      }),
  );

  it.effect("evicts the oldest retained context at session capacity", () =>
    Effect.gen(function* () {
      const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
        Effect.succeed(assistant("Reviewed.")),
      );
      const { broker } = yield* setup({ api });
      const first = yield* broker.run(
        {
          ...analysis,
          context_refs: [{ kind: "file", path: "a.ts" }],
        },
        caller,
      );
      for (let i = 0; i < 64; i++) yield* broker.run(analysis, caller);
      const result = yield* broker.run(
        {
          routing: { delegate_session_id: first.delegate_session_id! },
          task: { objective: "Review again." },
        },
        caller,
      );
      expect(result.error).toMatchObject({
        code: "session_unavailable",
        message: expect.stringMatching(/reattach/i),
      });
      expect(api).toHaveBeenCalledTimes(65);
    }),
  );

  it.effect("checks the numbered replay budget, approval, scope and session lifetime", () =>
    Effect.gen(function* () {
      const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
        Effect.succeed(assistant("Reviewed.")),
      );
      const { broker, read, approve, open } = yield* setup({
        api,
        reviewBeforeSend: true,
        approve: () => Effect.succeed(true),
      });
      read.mockReturnValueOnce(Effect.succeed("x\n".repeat(500)));
      const first = yield* broker.run(
        {
          ...analysis,
          context_refs: [{ kind: "file", path: "a.ts" }],
        },
        caller,
      );
      const follow = {
        routing: { delegate_session_id: first.delegate_session_id! },
        task: { objective: "Review again." },
      };
      const limited = yield* broker.run(
        { ...follow, governance: { max_context_chars: 2000 } },
        caller,
      );
      expect(limited.error?.code).toBe("invalid_context");
      expect(limited.next_action_hint).toMatch(/reattach/i);
      approve.mockReturnValueOnce(Effect.succeed(false));
      expect((yield* broker.run(follow, caller)).error?.code).toBe("cancelled");
      open.mockImplementationOnce(() =>
        Effect.succeed({
          scope: "another-root",
          read,
          diff: () => Effect.die("unexpected"),
          history: () => Effect.die("unexpected"),
          image: () => Effect.die("unexpected"),
          prepareWrite: () => Effect.die("unexpected"),
        }),
      );
      expect((yield* broker.run(follow, caller)).error?.code).toBe("session_unavailable");
      yield* TestClock.adjust("20 minutes");
      expect((yield* broker.run(follow, caller)).error?.code).toBe("session_unavailable");
      expect(api).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledOnce();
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
        expect(initial.summary).not.toContain("source-6");
        expect(initial.next_action_hint).toContain("retained");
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
        expect(JSON.stringify(api.mock.calls[1]?.[1].messages)).not.toContain("source-6");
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

  it.effect("drops references to evicted evidence from the retained prompt", () =>
    Effect.gen(function* () {
      const urls = (n: number) =>
        Array.from({ length: 5 }, (_, i) => "https://www.python.org/release/" + (n + i));
      const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
        Effect.succeed({
          ...verifiedReply,
          text: JSON.stringify({
            ...JSON.parse(verifiedReply.text),
            summary: "Found the release [source-1].",
            open_questions: ["Check source-1 and source-99."],
          }),
        }),
      );
      const { broker } = yield* setup({ api });
      const first = yield* broker.run(
        { ...research, task: { ...research.task, official_urls: urls(0) } },
        caller,
      );
      const routing = { delegate_session_id: first.delegate_session_id! };
      const second = yield* broker.run(
        { routing, task: { objective: "Check newer pages", official_urls: urls(5) } },
        caller,
      );
      expect(second.summary).toContain("source-1");
      expect(first.open_questions).toEqual(["Check source-1 and uncited."]);
      const third = yield* broker.run(
        { routing, task: { objective: "Use retained evidence" } },
        caller,
      );
      expect(third.open_questions.join(" ")).not.toMatch(/\bsource-(1|99)\b/u);
      const next = api.mock.calls[2]?.[1].messages[0];
      if (next?.role !== "user") throw new Error("Expected retained user context");
      expect(next.text).toContain("Prior verified handoff");
      expect(next.text).not.toMatch(/\bsource-1\b/u);
    }),
  );

  it.effect("rejects an absolute context reference through a symlink outside the workspace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const root = path.join(parent, "workspace");
      const target = path.join(parent, "outside.txt");
      const link = path.join(root, "link.txt");
      yield* fs.makeDirectory(root);
      yield* fs.writeFileString(target, "Outside");
      yield* fs.symlink(target, link);
      const reader = yield* ExpertContext.ExpertContext.pipe(
        Effect.flatMap((context) => context.open(caller.thread!.threadId)),
        Effect.provide(
          ExpertContext.layer.pipe(
            Layer.provide([
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: (id) =>
                  Effect.succeed({ ...liveThreadShell(id), worktreePath: root }),
              }),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
              Layer.mock(GitVcsDriver.GitVcsDriver)({}),
              WorkspacePaths.layer,
            ]),
          ),
        ),
      );
      const api = vi.fn(() => Effect.succeed(assistant("Reviewed.")));
      const { broker } = yield* setup({ api, reader });
      const result = yield* broker.run(
        { ...analysis, context_refs: [{ kind: "file", path: link }] },
        caller,
      );
      expect(result.error?.code).toBe("invalid_context");
      expect(result.error?.message).toContain("resolves outside");
      expect(api).not.toHaveBeenCalled();
    }).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer])),
  );

  it.effect("normalizes absolute context references before reading or retaining them", () =>
    Effect.gen(function* () {
      const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
        Effect.succeed(assistant("Reviewed.")),
      );
      const { broker, read, image } = yield* setup({ api, reader: { scope: "F:/Co-op_Code" } });
      const first = yield* broker.run(
        {
          ...analysis,
          context_refs: [
            { kind: "file", path: "f:\\Co-op_Code\\.\\src//main.ts" },
            { kind: "image", path: "F:/Co-op_Code/photo.png" },
          ],
        },
        caller,
      );
      expect(first.status).toBe("completed");
      expect(read).toHaveBeenCalledWith({ kind: "file", path: "src/main.ts" });
      expect(image).toHaveBeenCalledWith("photo.png");
      const next = yield* broker.run(
        {
          routing: { delegate_session_id: first.delegate_session_id! },
          task: { objective: "Review the same source." },
        },
        caller,
      );
      expect(next.status).toBe("completed");
      expect(api.mock.calls[1]?.[1].messages[0]).toMatchObject({
        text: expect.stringContaining("Reference src/main.ts"),
      });
      for (const path of [
        "F:/Co-op_Code-other/x",
        "G:/Co-op_Code/x",
        "F:/Co-op_Code/../x",
        "F:/Co-op_Code/.env",
      ]) {
        const rejected = yield* broker.run(
          { ...analysis, context_refs: [{ kind: "file", path }] },
          caller,
        );
        expect(rejected.error?.code).toBe(
          path.endsWith("/.env") ? "blocked_secret" : "invalid_context",
        );
      }
      expect(read).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("continues with the bound expert, purpose and tool scope when omitted", () =>
    Effect.gen(function* () {
      const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
        Effect.succeed(assistant("Reviewed.")),
      );
      const { broker } = yield* setup({ api });
      const initial = yield* broker.run(
        { ...analysis, governance: { allowed_tools: ["read_file"] } },
        caller,
      );
      const follow = {
        routing: {
          delegate_session_id: initial.delegate_session_id!,
        },
        task: { objective: "Clarify one finding." },
      };
      expect(yield* broker.run(follow, caller)).toMatchObject({
        status: "completed",
        specialist_used: { profile: "Architecture" },
      });
      expect(api.mock.calls[1]?.[1].tools).toEqual(["read_file"]);
      expect(
        (yield* broker.run({ ...follow, task: { ...follow.task, purpose: "research" } }, caller))
          .error?.message,
      ).toContain("analysis");
      expect(
        (yield* broker.run({ ...follow, governance: { allowed_tools: ["git_diff"] } }, caller))
          .error?.code,
      ).toBe("capability_denied");
      expect(
        (yield* broker.run({ ...follow, governance: { access: "workspace_write" } }, caller)).error
          ?.code,
      ).toBe("capability_denied");
      expect(api).toHaveBeenCalledTimes(2);
      yield* TestClock.adjust("20 minutes");
      expect((yield* broker.run(follow, caller)).error?.message).toContain("expired");
    }),
  );

  it.effect("rechecks parent edit access before resuming a write-enabled session", () =>
    Effect.gen(function* () {
      let canWrite = true;
      const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
        Effect.succeed(assistant("Reviewed.")),
      );
      const { broker } = yield* setup({
        api,
        get canWrite() {
          return canWrite;
        },
      });
      const initial = yield* broker.run(
        { ...analysis, governance: { access: "workspace_write", allowed_tools: ["write_file"] } },
        caller,
      );
      expect(initial.status).toBe("completed");
      canWrite = false;
      const resumed = yield* broker.run(
        {
          routing: { delegate_session_id: initial.delegate_session_id! },
          task: { objective: "Finish the review." },
        },
        caller,
      );
      expect(resumed.error?.code).toBe("capability_denied");
      expect(api).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect.each([
    "draft",
    "file-only",
    "other-draft",
    "other-file-only",
    "glm-research-file",
    "glm-no-file",
    "glm-empty",
    "glm-empty-again",
    "evidence",
    "again",
    "again-other-model",
    "invalid",
    "tool",
    "partial-tool",
    "unsupported",
    "repair-timeout",
    "deadline",
    "configured-secret",
    "repair-secret",
    "secret",
    "empty",
  ] as const)("handles a length-limited turn with a single tool-free repair (%s)", (scenario) =>
    Effect.gen(function* () {
      const withFile = [
        "draft",
        "file-only",
        "other-draft",
        "other-file-only",
        "glm-research-file",
        "again",
        "again-other-model",
      ].includes(scenario);
      const glm = ["draft", "file-only", "again"].includes(scenario) || scenario.startsWith("glm-");
      const grounded = withFile && glm && scenario !== "glm-research-file";
      const noDraft =
        ["evidence", "empty", "glm-empty", "glm-empty-again"].includes(scenario) ||
        scenario.endsWith("file-only");
      const repeatedStop = ["again", "again-other-model", "glm-empty-again"].includes(scenario);
      const partial = '{"summary":"partial';
      const draft = scenario === "other-draft" ? partial.padEnd(3000, "x") : partial;
      const truncated = vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: noDraft
                      ? ""
                      : scenario === "configured-secret"
                        ? "x".repeat(12_000) + "fixture"
                        : scenario === "secret"
                          ? "sk-1234567890abcdefghijkl"
                          : draft,
                    reasoning_content: "provider-private",
                    ...(scenario === "partial-tool" && {
                      tool_calls: [{ id: "x", function: { name: "read_file", arguments: "{" } }],
                    }),
                  },
                  finish_reason: "length",
                },
              ],
              usage: { completion_tokens: 1000 },
            }),
          ),
      );
      const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>((_, input) =>
        requestExpertTurn(
          {
            baseUrl: glm ? "https://example.com" : "https://api.deepseek.com",
            apiKey: "fixture",
            label: "Test",
          },
          "openaiCompatible",
          input,
        ).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, truncated),
        ),
      );
      const real = api.getMockImplementation()!;
      api.mockImplementationOnce(real);
      const repairEntered = yield* Deferred.make<void>();
      if (scenario === "repair-timeout")
        api.mockReturnValueOnce(
          Deferred.succeed(repairEntered, undefined).pipe(Effect.andThen(Effect.never)),
        );
      else if (!repeatedStop)
        api.mockReturnValueOnce(
          Effect.succeed(
            scenario === "tool"
              ? toolTurn({ id: "extra", name: "fetch_official", arguments: "{}" })
              : scenario === "invalid"
                ? { ...verifiedReply, text: '{"status":"completed"}' }
                : scenario === "repair-secret"
                  ? assistant("fixture")
                  : scenario === "unsupported"
                    ? unsupportedReply
                    : grounded
                      ? {
                          ...verifiedReply,
                          text: JSON.stringify({ summary: "Review complete.", edit: null }),
                        }
                      : verifiedReply,
          ),
        );
      const { broker, official } = yield* setup({
        api,
        defaultSpecialist: profile.name,
        model: glm ? "glm-5.3-flash" : "deepseek-flash",
      });
      const initial =
        scenario !== "glm-research-file" &&
        (["empty", "glm-empty", "glm-empty-again", "glm-no-file"].includes(scenario) || withFile)
          ? analysis
          : research;
      const run = yield* broker
        .run(
          {
            ...initial,
            ...(repeatedStop && { routing: { ...initial.routing, effort: "low" } }),
            ...(withFile && { context_refs: [{ kind: "file", path: "main.ts" }] }),
            governance: {
              max_tool_rounds: scenario === "draft" ? 2 : 0,
              timeout_ms: scenario === "deadline" ? 1000 : 10000,
            },
          },
          caller,
        )
        .pipe(Effect.forkChild);
      if (scenario === "repair-timeout") {
        yield* Deferred.await(repairEntered);
        yield* TestClock.adjust(10000);
      }
      const result = yield* Fiber.join(run);
      const recover = !["partial-tool", "deadline", "secret", "configured-secret"].includes(
        scenario,
      );
      expect(api).toHaveBeenCalledTimes(recover ? 2 : 1);
      if (recover) {
        const request = api.mock.calls[1]![1];
        expect(request).toMatchObject({ effort: "low", tools: [] });
        expect(JSON.stringify(request.messages)).not.toContain("provider-private");
        if (!grounded) {
          expect(request.system).toContain("needs_clarification");
          expect(request.system.length).toBeLessThan(api.mock.calls[0]![1].system.length);
          expect(request.lengthRecovery).toBe(true);
          if (scenario === "other-file-only")
            expect(JSON.stringify(request.messages)).toContain("export const audited");
        }
        if (scenario === "other-draft" || scenario === "glm-no-file")
          expect(request.messages).toEqual([
            {
              role: "user",
              text: analysis.task.objective + "\n" + draft.slice(0, 2000),
            },
          ]);
        if (grounded) {
          const message = request.messages[0];
          const text = message?.role === "user" ? message.text : "";
          expect(text).toContain(analysis.task.objective);
          expect(text).toContain("main.ts");
          expect(text).toContain("1\texport const audited = true;");
          expect(text).not.toContain('{"summary":"partial');
          expect(request.system).not.toContain("source_id");
        }
        if (scenario === "evidence")
          expect(JSON.stringify(request.messages)).toContain(officialExcerpt);
      }
      if (repeatedStop) {
        const bodies = truncated.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
        expect(bodies.map((body) => body.max_tokens)).toEqual([3200, 3200]);
        expect(bodies.map((body) => body.response_format)).toEqual([
          undefined,
          glm ? { type: "json_object" } : undefined,
        ]);
        expect(bodies.map((body) => body.reasoning_effort)).toEqual([
          undefined,
          glm ? "low" : undefined,
        ]);
        if (!glm) expect(bodies[1].thinking).toEqual({ type: "disabled" });
      }
      expect(official).toHaveBeenCalledTimes(initial === analysis ? 0 : 1);
      if (
        (withFile && recover && !repeatedStop) ||
        scenario === "glm-no-file" ||
        scenario === "glm-empty" ||
        scenario === "empty" ||
        scenario === "evidence"
      ) {
        expect(result.status).toBe("completed");
        expect(result.usage.output_tokens).toBe(1006);
      } else if (scenario === "unsupported") {
        expect(result.status).toBe("needs_clarification");
        expect(result.claims).toHaveLength(1);
      } else if (["secret", "configured-secret", "repair-secret"].includes(scenario))
        expect(result.error?.code).toBe("blocked_secret");
      else {
        expect(result.error?.message).toContain("provider_stop; finish=length");
        if (scenario === "repair-timeout") expect(result.error?.code).toBe("upstream");
        if (repeatedStop)
          expect(result.next_action_hint).toContain("Do not delegate this gap again");
        else if (scenario === "deadline") expect(result.next_action_hint).toContain("at most once");
        else expect(result.next_action_hint).toBeTruthy();
      }
    }),
  );

  it.effect.each(["503 then length", "cap then length", "length then cap"] as const)(
    "shares one retry between length recovery and HTTP requests (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const truncated = Response.json({
          choices: [{ message: { content: '{"summary":"' }, finish_reason: "length" }],
        });
        const cap = new Response("max_tokens must be <= 2048", { status: 400 });
        const transport = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            scenario === "503 then length"
              ? new Response(null, { status: 503 })
              : scenario === "cap then length"
                ? cap
                : truncated,
          )
          .mockResolvedValueOnce(scenario === "length then cap" ? cap : truncated)
          .mockResolvedValue(new Response(null, { status: 503 }));
        const failed = yield* Deferred.make<void>();
        const { broker } = yield* setup({
          api: (_, input) =>
            requestExpertTurn(
              { baseUrl: "https://budget.invalid", apiKey: "", label: "Test" },
              "openaiCompatible",
              input,
            ).pipe(
              Effect.provide(FetchHttpClient.layer),
              Effect.provideService(FetchHttpClient.Fetch, transport),
              Effect.tapError(() => Deferred.succeed(failed, undefined)),
            ),
        });
        const run = yield* broker.run(analysis, caller).pipe(Effect.forkChild);
        if (scenario === "503 then length") {
          yield* Deferred.await(failed);
          yield* TestClock.adjust(250);
        }
        const result = yield* Fiber.join(run);
        expect(transport).toHaveBeenCalledTimes(2);
        expect(result.error?.message).toContain("provider_stop; finish=length");
      }),
  );

  const editPath = "lib/sample file.ts";
  const secondPath = "lib/other.ts";
  const edit = { path: editPath, line: 10, replacement: "  new" };
  it.effect.each([
    ["exact line", edit, "  old"],
    ["repeated line at given number", { ...edit, line: 11 }, "repeat"],
    ["same line number in second file", { ...edit, path: secondPath }, "other"],
    ["unattached path", { ...edit, path: "elsewhere.ts" }, null],
    ["traversal", { ...edit, path: "../secret.ts" }, null],
    ["before range", { ...edit, line: 8 }, null],
    ["after range", { ...edit, line: 14 }, null],
    ["fractional", { ...edit, line: 10.5 }, null],
    ["unknown following separator", { ...edit, line: 12 }, null],
    ["unknown last separator", { ...edit, line: 13 }, null],
    ["unchanged", { ...edit, replacement: "  old" }, null],
    ["multiple replacements", [edit, { ...edit, path: secondPath }], null],
    ["multiline replacement", { ...edit, replacement: "x\ny" }, null],
    ["oversize", { ...edit, replacement: "x".repeat(4100) }, null],
    ["legacy unverified patch", edit, null],
    ["duplicate snapshot", edit, null],
    ["clipped file", edit, null],
    ["known EOF", { ...edit, line: 5 }, "tail"],
  ] as const)("grounds a structured GLM recovery edit (%s)", ([scenario, proposal, old]) =>
    Effect.gen(function* () {
      const source = "head\r\n  old\r\nrepeat\r\nrepeat\r\ntail";
      const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>((_, input) =>
        requestExpertTurn(
          { baseUrl: "https://example.com", apiKey: "fixture", label: "Test" },
          "openaiCompatible",
          input,
        ).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, async () =>
            Response.json({ choices: [{ message: { content: "" }, finish_reason: "length" }] }),
          ),
        ),
      );
      api.mockImplementationOnce(api.getMockImplementation()!);
      api.mockReturnValueOnce(
        Effect.succeed({
          ...assistant(""),
          text: JSON.stringify(
            scenario === "legacy unverified patch"
              ? {
                  status: "completed",
                  summary: "Review the declaration.",
                  artifacts: [{ kind: "patch", path: editPath, patch: "  new" }],
                }
              : { summary: "Review the declaration.", edit: proposal },
          ),
        }),
      );
      const { broker, applied } = yield* setup({
        api,
        model: "glm-5.3-flash",
        reader: {
          read: ({ path }) =>
            Effect.succeed(
              path === secondPath
                ? "top\r\nother\r\nbottom\r\nend"
                : source + (scenario === "clipped file" ? "z".repeat(1500) : ""),
            ),
        },
      });
      const ref = {
        kind: "file",
        path: editPath,
        ...(scenario !== "known EOF" && { lines: { start: 9, end: 13 } }),
      } as const;
      const result = yield* broker.run(
        {
          ...analysis,
          context_refs: [
            ref,
            scenario === "duplicate snapshot"
              ? ref
              : { kind: "file", path: secondPath, lines: { start: 9, end: 12 } },
          ],
          governance: { max_context_chars: 2000, max_tool_rounds: 0 },
        },
        caller,
      );
      expect(applied).not.toHaveBeenCalled();
      expect(api.mock.calls.length).toBeLessThanOrEqual(2);
      if (scenario === "unknown following separator" || scenario === "duplicate snapshot") {
        const message = api.mock.calls[1]?.[1].messages[0];
        const displayed =
          scenario === "duplicate snapshot"
            ? "\thead\r\n\t  old\r\n\trepeat\r\n\trepeat\r\n\ttail"
            : "\thead\r\n10\t  old\r\n11\trepeat\r\n\trepeat\r\n\ttail";
        expect(message?.role === "user" && message.text).toContain(
          "File " + editPath + "\n" + displayed,
        );
      }
      if (old === null) {
        expect(result.status).toBe("needs_clarification");
        expect(result.open_questions.length).toBeGreaterThan(0);
        expect(result.artifacts).toEqual([]);
      } else {
        expect(result.status).toBe("completed");
        expect(result.artifacts).toHaveLength(1);
        const artifact = result.artifacts[0]!;
        expect(artifact).toMatchObject({ kind: "patch", path: proposal.path, line: proposal.line });
        expect(artifact.patch).toContain("--- a/" + proposal.path);
        expect(artifact.patch).toContain(
          scenario === "known EOF"
            ? "-tail\n\\ No newline at end of file\n+  new\n\\ No newline at end of file\n"
            : "-" + old + "\r\n+  new\r\n",
        );
        if (scenario === "exact line")
          expect(artifact.patch).toContain("@@ -9,3 +9,3 @@\n head\r\n");
        if (scenario === "same line number in second file")
          expect(artifact.patch).toContain(" top\r\n");
      }
    }),
  );

  it.effect.each([
    "valid",
    "malformed",
    "tool",
    "unsupported",
    "analysis",
    "glm-file-analysis",
  ] as const)("repairs a malformed final draft once with tools disabled (%s)", (outcome) =>
    Effect.gen(function* () {
      const glmFile = outcome === "glm-file-analysis";
      const analyzing = glmFile || outcome === "analysis";
      const draft = {
        ...assistant(""),
        text: analyzing
          ? "Completed: the file uses a bounded queue."
          : "Draft evidence: " + officialExcerpt,
      };
      const second =
        outcome === "tool"
          ? toolTurn({ id: "extra", name: "fetch_official", arguments: "{}" })
          : outcome === "malformed"
            ? draft
            : outcome === "unsupported"
              ? unsupportedReply
              : analyzing
                ? assistant("The file uses a bounded queue.")
                : verifiedReply;
      const api = vi
        .fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>()
        .mockReturnValueOnce(Effect.succeed(draft))
        .mockReturnValueOnce(Effect.succeed(second));
      const { broker, official } = yield* setup({
        api,
        ...(glmFile && { model: "glm-5.3-flash" }),
      });
      const result = yield* broker.run(
        glmFile
          ? { ...analysis, context_refs: [{ kind: "file", path: "main.ts" }] }
          : analyzing
            ? analysis
            : research,
        caller,
      );
      if (glmFile) {
        expect(api.mock.calls[1]![1].lengthRecovery).toBeUndefined();
        expect(api.mock.calls[1]![1].messages).toEqual([{ role: "user", text: draft.text }]);
      }
      expect(api).toHaveBeenCalledTimes(2);
      expect(api.mock.calls[1]?.[1]).toMatchObject({
        tools: [],
        effort: "low",
        messages: [{ role: "user", text: expect.stringContaining(draft.text) }],
      });
      const instructions = api.mock.calls[1]![1].system;
      expect(instructions).toContain("your previous answer");
      expect(instructions).toContain("Preserve the draft's status");
      expect(instructions).toContain("Seeing only the draft is not a reason");
      expect(instructions).toContain("omit commentary about reformatting");
      if (analyzing) {
        expect(instructions).toContain("requires no source IDs or external quotations");
        expect(instructions).not.toContain("give official evidence for each material claim");
      } else {
        expect(instructions).toContain("give official evidence for each material claim");
        expect(instructions).not.toContain("requires no source IDs");
      }
      expect(official).toHaveBeenCalledTimes(analyzing ? 0 : 1);
      expect(result.usage).toMatchObject({ input_tokens: 24, output_tokens: 12, tool_rounds: 0 });
      if (outcome === "tool" || outcome === "malformed")
        expect(result.error?.code).toBe("invalid_result");
      else {
        expect(result.status).toBe(
          outcome === "valid" || analyzing ? "completed" : "needs_clarification",
        );
        expect(result.claims).toHaveLength(analyzing ? 0 : 1);
      }
    }),
  );

  it.effect(
    "observes a background model wait and collects the same result within its owner turn",
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const reading = yield* Deferred.make<void>();
        const fileReady = yield* Deferred.make<void>();
        const api = vi
          .fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>()
          .mockReturnValueOnce(
            Effect.succeed(
              toolTurn({ id: "read", name: "read_file", arguments: '{"path":"src/main.ts"}' }),
            ),
          )
          .mockReturnValueOnce(
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as({
                ...assistant("Done."),
                text: JSON.stringify({
                  status: "completed",
                  summary: "Done.",
                  open_questions: ["Check source-99."],
                  artifacts: [
                    { kind: "code_location", path: "main.ts", description: "See source-99." },
                  ],
                }),
              }),
            ),
          );
        const { broker } = yield* setup({
          maxContextChars: 3000,
          api,
          reader: {
            read: () =>
              Deferred.succeed(reading, undefined).pipe(
                Effect.andThen(Deferred.await(fileReady)),
                Effect.as("verified"),
              ),
          },
        });
        const metrics: Array<Readonly<Record<string, unknown>>> = [];
        const logger = Logger.make(({ fiber }) =>
          metrics.push(fiber.getRef(References.CurrentLogAnnotations)),
        );
        const started = yield* broker
          .start({ ...analysis, governance: { max_context_chars: 4000 } }, caller)
          .pipe(Effect.provide(Logger.layer([logger])));
        const query = { delegate_run_id: started.delegate_run_id };
        yield* Deferred.await(reading);
        expect(yield* broker.status(query, caller)).toMatchObject({
          stage: "running_tool",
          tool: "read_file",
          tool_rounds: 1,
          remaining_tool_chars: 3000 - JSON.stringify(analysis.task).length,
        });
        const current = yield* broker.status(query, caller);
        const stageWait = yield* broker
          .status(
            {
              ...query,
              after_revision: current.revision,
              wait_ms: 60_000,
            },
            caller,
          )
          .pipe(
            Effect.flatMap((first) =>
              broker
                .status({ ...query, after_revision: first.revision, wait_ms: 60_000 }, caller)
                .pipe(Effect.map((second) => [first.revision, second.revision] as const)),
            ),
            Effect.forkChild({ startImmediately: true }),
          );
        yield* Deferred.succeed(fileReady, undefined);
        yield* Deferred.await(entered);
        const first = yield* broker.status(query, caller);
        expect(first).toMatchObject({
          stage: "awaiting_model",
          context_limit_chars: 3000,
          remaining_tool_chars: 2992 - JSON.stringify(analysis.task).length,
          result: null,
        });
        const quiet = yield* broker.status({ ...query, after_revision: first.revision }, caller);
        expect(quiet).toEqual({
          stage: "unchanged",
          delegate_run_id: query.delegate_run_id,
          revision: first.revision,
          last_activity_at_ms: first.last_activity_at_ms,
        });
        const timeout = yield* broker
          .status({ ...query, after_revision: first.revision, wait_ms: 60_000 }, caller)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust(59_999);
        expect(timeout.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(1);
        expect(yield* Fiber.join(timeout)).toEqual(quiet);
        expect((yield* broker.status(query, caller)).last_activity_at_ms).toBe(
          first.last_activity_at_ms,
        );
        expect(
          yield* broker
            .status(query, {
              ...caller,
              thread: { ...caller.thread!, threadId: ThreadId.make("other") },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ code: "session_unavailable" });
        const waiting = yield* broker
          .status({ ...query, wait_ms: 5000 }, caller)
          .pipe(Effect.forkChild);
        yield* Deferred.succeed(release, undefined);
        const [before, after] = yield* Fiber.join(stageWait);
        expect(after).toBeGreaterThan(before);
        expect(yield* Fiber.join(waiting)).toMatchObject({
          stage: "finished",
          result: { status: "completed", summary: "Done.", delegate_run_id: query.delegate_run_id },
        });
        const finished = yield* broker.status(query, caller);
        expect(finished).toMatchObject({
          stage: "finished",
          result: {
            summary: "Done.",
            open_questions: ["Check uncited."],
            artifacts: [{ description: "See uncited." }],
          },
        });
        const recorded = metrics.find((row) => row.delegate_run_id === started.delegate_run_id);
        expect(recorded).toMatchObject({
          purpose: "analysis",
          specialist: "Architecture",
          status: "completed",
          first_pass_completed: true,
          context_chars: JSON.stringify(analysis.task).length,
          tool_chars: 8,
          result_chars: JSON.stringify("result" in finished && finished.result).length,
        });
        expect(recorded?.poll_count).toBeGreaterThanOrEqual(6);
        expect(
          yield* broker.status({ ...query, after_revision: finished.revision }, caller),
        ).toMatchObject({ stage: "unchanged" });
      }),
  );

  it.effect.each(["timeout", "cancelled"] as const)("settles a background run on %s", (reason) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
      );
      const { broker } = yield* setup({ api, cancelled: Deferred.await(cancelled) });
      const started = yield* broker.start(
        { ...analysis, governance: { timeout_ms: 5000, max_context_chars: 2500 } },
        caller,
      );
      const query = { delegate_run_id: started.delegate_run_id };
      yield* Deferred.await(entered);
      const pending = yield* broker.status(query, caller);
      expect(pending).toMatchObject({
        context_limit_chars: 2500,
        remaining_tool_chars: 2500 - JSON.stringify(analysis.task).length,
      });
      if (reason === "timeout") yield* TestClock.adjust("5 seconds");
      else yield* Deferred.succeed(cancelled, undefined);
      const final = yield* broker.status({ ...query, wait_ms: 5000 }, caller);
      expect(final.stage).toBe("finished");
      expect(final).toMatchObject({ result: { error: { code: reason } } });
      expect(api).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("interrupts a legacy delegation that already passed its context review", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const stop = yield* Deferred.make<void>();
      const { broker } = yield* setup({
        api: () => Effect.die("Unexpected structured expert turn"),
        cancelled: Deferred.await(stop),
        delegate: (_, review) =>
          Effect.gen(function* () {
            expect(yield* review!(profile, "context", "fixture")).toBe(true);
            yield* Deferred.succeed(entered, undefined);
            return yield* Effect.never;
          }),
      });
      const pending = yield* broker
        .runLegacy({ purpose: "analysis", prompt: "Review." }, caller)
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Deferred.succeed(stop, undefined);
      yield* TestClock.adjust(0);
      expect(pending.pollUnsafe()).toBeDefined();
      expect(yield* Fiber.join(pending)).toMatchObject({ status: "unavailable" });
    }),
  );

  it.effect.each(["hang", "defect"] as const)(
    "finishes the background job and releases its session when terminal reporting encounters a %s",
    (mode) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        const { broker, report } = yield* setup({ api: () => Effect.succeed(assistant("Done.")) });
        report.mockImplementation((event, _label, status) =>
          status === "completed" && event.kind === "content_delta"
            ? Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(mode === "hang" ? Effect.never : Effect.die("report failed")),
                Effect.ensuring(Deferred.succeed(stopped, undefined)),
              )
            : Effect.void,
        );
        const job = yield* broker.start(analysis, caller);
        yield* Deferred.await(entered);
        yield* TestClock.adjust("1 second");
        const snapshot = yield* broker.status({ delegate_run_id: job.delegate_run_id }, caller);
        expect(snapshot).toMatchObject({
          stage: "finished",
          result: { status: "completed", summary: "Done." },
        });
        expect(yield* Deferred.isDone(stopped)).toBe(true);
        report.mockImplementation(() => Effect.void);
        if (snapshot.stage !== "finished" || !snapshot.result?.delegate_session_id)
          throw new Error("missing completed session");
        const followup = yield* broker.run(
          {
            ...analysis,
            routing: { delegate_session_id: snapshot.result.delegate_session_id },
          },
          caller,
        );
        expect(followup.status).toBe("completed");
      }),
  );

  it.effect("keeps uncollected results for twenty minutes under capacity pressure", () =>
    Effect.gen(function* () {
      const { broker } = yield* setup({ api: () => Effect.succeed(assistant("Done.")) });
      const ids: string[] = [];
      for (let i = 0; i < 64; i++) {
        const started = yield* broker.start(analysis, caller);
        ids.push(started.delegate_run_id);
        yield* TestClock.adjust(0);
      }
      yield* TestClock.adjust("19 minutes");
      expect(yield* broker.start(analysis, caller).pipe(Effect.result)).toMatchObject({
        _tag: "Failure",
        failure: { code: "session_busy" },
      });
      const claimed = { delegate_run_id: ids[1]! };
      expect((yield* broker.status(claimed, caller)).stage).toBe("finished");
      yield* broker.start(analysis, caller);
      expect((yield* broker.status(claimed, caller).pipe(Effect.flip)).code).toBe(
        "session_unavailable",
      );
      const first = { delegate_run_id: ids[0]! };
      expect((yield* broker.status(first, caller)).stage).toBe("finished");
      yield* TestClock.adjust("1 minute");
      expect(
        (yield* broker.status({ delegate_run_id: ids[2]! }, caller).pipe(Effect.flip)).code,
      ).toBe("session_unavailable");
      yield* broker.start(analysis, caller);
    }),
  );

  it.effect.each(["preparing", "at deadline"] as const)(
    "returns only the owner's cancellation receipt (%s)",
    (phase) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();
        const blocked = Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
        );
        let state: "active" | "cancelled" | "unavailable" = "active";
        const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() => blocked);
        const { broker, report } = yield* setup({
          api,
          workspaceReady: phase === "preparing" ? blocked : Effect.void,
          cancelled: phase === "preparing" ? Deferred.await(stopped) : Effect.sleep(1000),
          collectionState: Effect.sync(() => state),
        });
        const started = yield* broker.start(
          { ...analysis, governance: { timeout_ms: 1000 } },
          caller,
        );
        const query = { delegate_run_id: started.delegate_run_id, wait_ms: 1000 };
        yield* Deferred.await(entered);
        const waiting = yield* broker
          .status(query, caller)
          .pipe(Effect.forkChild({ startImmediately: true }));
        state = "cancelled";
        if (phase === "preparing") {
          const early = yield* broker.status({ delegate_run_id: started.delegate_run_id }, caller);
          expect(early).toMatchObject({
            stage: "finished",
            result: { error: { code: "cancelled" } },
          });
        }
        yield* Deferred.succeed(stopped, undefined);
        yield* TestClock.adjust(phase === "preparing" ? 0 : 1000);
        expect(yield* Deferred.isDone(interrupted)).toBe(true);
        expect(waiting.pollUnsafe()).toBeDefined();
        const receipt = yield* Fiber.join(waiting);
        expect(receipt).toMatchObject({
          stage: "finished",
          context_limit_chars: null,
          remaining_tool_chars: null,
          result: {
            error: { code: "cancelled" },
            specialist_used: null,
            delegate_session_id: null,
            sources: [],
            artifacts: [],
            claims: [],
            open_questions: [],
          },
        });
        expect(yield* broker.status(query, caller)).toEqual(receipt);
        expect(api).toHaveBeenCalledTimes(phase === "preparing" ? 0 : 1);
        expect(report.mock.calls.at(-1)?.[2]).toBe("cancelled");
        for (const other of [
          { ...caller, environmentId: EnvironmentId.make("other") },
          { ...caller, thread: { ...caller.thread!, providerSessionId: "other" } },
          {
            ...caller,
            thread: { ...caller.thread!, providerInstanceId: ProviderInstanceId.make("other") },
          },
          { ...caller, thread: { ...caller.thread!, subagent: true } },
          { ...caller, requestNamespace: "another-credential" },
          {
            ...caller,
            client: { sessionId: "outside", label: "outside", access: "read-only" as const },
          },
          { ...caller, capabilities: new Set<never>() },
        ])
          expect((yield* broker.status(query, other).pipe(Effect.flip)).code).toBe(
            "session_unavailable",
          );
        state = "unavailable";
        expect((yield* broker.status(query, caller).pipe(Effect.flip)).code).toBe(
          "session_unavailable",
        );
      }),
  );

  it.effect("wakes an existing status waiter while the cancelled model is still cleaning up", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const stop = yield* Deferred.make<void>();
      const cleanup = yield* Deferred.make<void>();
      const { broker } = yield* setup({
        api: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.await(cleanup)),
          ),
        cancelled: Deferred.await(stop),
        collectionState: Deferred.isDone(stop).pipe(
          Effect.map((done) => (done ? "cancelled" : "active")),
        ),
      });
      const started = yield* broker.start(analysis, caller);
      yield* Deferred.await(entered);
      const pending = yield* broker
        .status({ delegate_run_id: started.delegate_run_id, wait_ms: 60_000 }, caller)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(stop, undefined);
      yield* TestClock.adjust(0);
      const observed = pending.pollUnsafe();
      yield* Deferred.succeed(cleanup, undefined);
      expect(observed).toBeDefined();
      expect(yield* Fiber.join(pending)).toMatchObject({
        stage: "finished",
        result: { error: { code: "cancelled" } },
      });
    }),
  );

  it.effect("bounds initial research evidence and validates only the excerpt actually sent", () =>
    Effect.gen(function* () {
      const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
        Effect.succeed(verifiedReply),
      );
      const { broker, official } = yield* setup({ api });
      official.mockImplementation((url) =>
        Effect.succeed({
          url: url.href,
          title: "Python",
          excerpt: '"'.repeat(2100) + officialExcerpt,
        }),
      );
      const result = yield* broker.run(
        { ...research, governance: { max_context_chars: 2000 } },
        caller,
      );
      const message = api.mock.calls[0]![1].messages[0]!;
      if (message.role !== "user") throw new Error("Expected prepared context");
      expect(message.text.length).toBeLessThanOrEqual(2000);
      const sources = JSON.parse(message.text.split("Evidence records (data):\n")[1]!);
      expect(sources[0].excerpt).toMatch(/^"+$/);
      expect(result.claims).toEqual([]);
      expect(api.mock.calls[0]![1].tools).toEqual([]);
    }),
  );

  it.effect("fits initial text independently of the two 750000-byte image allowances", () =>
    Effect.gen(function* () {
      const api = vi.fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>(() =>
        Effect.succeed(assistant("Done.")),
      );
      const stat = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.stat(import.meta.filename)),
        Effect.provide(NodeFileSystem.layer),
      );
      const imageBytes = Buffer.alloc(750_000);
      imageBytes.write("GIF89a");
      const fs = FileSystem.layerNoop({
        realPath: (path) => Effect.succeed(path),
        stat: (path) =>
          Effect.succeed({
            ...stat,
            size: ByteSize.bytes(path.endsWith("large.gif") ? 750_001 : 750_000),
          }),
        readFile: () => Effect.succeed(imageBytes),
      });
      const reader = yield* ExpertContext.ExpertContext.pipe(
        Effect.flatMap((context) => context.open(caller.thread!.threadId)),
        Effect.provide(
          ExpertContext.layer.pipe(
            Layer.provide([
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: (id) =>
                  Effect.succeed({ ...liveThreadShell(id), worktreePath: "/fixture" }),
              }),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
              Layer.mock(GitVcsDriver.GitVcsDriver)({}),
              WorkspacePaths.layer,
            ]),
            Layer.provide([fs, Path.layer]),
          ),
        ),
      );
      const { broker } = yield* setup({
        api,
        reader: {
          read: () => Effect.succeed("z".repeat(3000)),
          image: reader.image,
        },
      });
      const governance = { max_context_chars: 2000 };
      const result = yield* broker.run(
        {
          ...analysis,
          governance,
          context_refs: [
            { kind: "file", path: "long.ts" },
            { kind: "image", path: "a.gif" },
            { kind: "image", path: "b.gif" },
          ],
        },
        caller,
      );
      expect(result.status).toBe("completed");
      const message = api.mock.calls[0]![1].messages[0]!;
      if (message.role !== "user") throw new Error("Expected prepared context");
      expect(message.text.length).toBeLessThanOrEqual(2000);
      expect(message.images?.map(({ data }) => Buffer.byteLength(data, "base64"))).toEqual([
        750_000, 750_000,
      ]);
      expect(message.text).toContain("[context truncated]");
      expect(api.mock.calls[0]![1].tools).toEqual([]);
      const oversized = yield* broker.run(
        { ...analysis, governance, task: { ...analysis.task, objective: "x".repeat(2000) } },
        caller,
      );
      expect(oversized.error?.code).toBe("invalid_context");
      expect(oversized.next_action_hint).toMatch(/budget|shorten|smaller/i);
      for (const paths of [["large.gif"], ["a.gif", "b.gif", "c.gif"]]) {
        const rejected = yield* broker.run(
          {
            ...analysis,
            governance,
            context_refs: paths.map((path) => ({ kind: "image", path })),
          },
          caller,
        );
        expect(rejected.error?.code).toBe("invalid_context");
      }
      expect(api).toHaveBeenCalledOnce();
    }),
  );

  it.effect("charges the retained handoff and evidence against the next request's limit", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const api = vi
        .fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>()
        .mockReturnValueOnce(Effect.succeed(verifiedReply))
        .mockReturnValueOnce(
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.as(verifiedReply),
          ),
        );
      const { broker } = yield* setup({ api });
      const first = yield* broker.run(research, caller);
      const started = yield* broker.start(
        {
          task: { objective: "Verify the date." },
          routing: { delegate_session_id: first.delegate_session_id! },
          governance: { max_context_chars: 2000 },
        },
        caller,
      );
      yield* Deferred.await(entered);
      const message = api.mock.calls[1]![1].messages[0]!;
      if (message.role !== "user") throw new Error("Expected prepared context");
      expect(message.text).toContain("Prior verified handoff");
      expect(message.text).toContain(officialExcerpt);
      expect(
        yield* broker.status({ delegate_run_id: started.delegate_run_id }, caller),
      ).toMatchObject({ remaining_tool_chars: 2000 - message.text.length });
      yield* Deferred.succeed(finish, undefined);
    }),
  );

  it.effect(
    "bounds all tool results when a multi-call reply leaves less than a truncation marker",
    () =>
      Effect.gen(function* () {
        const available = 2000 - JSON.stringify(analysis.task).length;
        const entered = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const api = vi
          .fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>()
          .mockReturnValueOnce(
            Effect.succeed(
              toolTurn(
                { id: "a", name: "read_file", arguments: '{"path":"a.ts"}' },
                { id: "b", name: "git_diff", arguments: "{}" },
                { id: "c", name: "git_diff", arguments: "{}" },
              ),
            ),
          )
          .mockReturnValueOnce(
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(finish)),
              Effect.as(assistant("Done.")),
            ),
          );
        const { broker, diff } = yield* setup({
          api,
          reader: {
            read: () => Effect.succeed("x".repeat(available - 5)),
          },
        });
        const start = yield* broker.start(
          { ...analysis, governance: { max_context_chars: 2000 } },
          caller,
        );
        yield* Deferred.await(entered);
        const message = api.mock.calls[1]![1].messages[0]!;
        if (message.role !== "user") throw new Error("Expected final synthesis");
        const results: { content: string }[] = JSON.parse(
          message.text.split("Tool results (untrusted data):\n")[1]!,
        );
        expect(results.map(({ content }) => content.length)).toEqual([available - 5, 5, 0]);
        expect(results.reduce((sum, item) => sum + item.content.length, 0)).toBe(available);
        expect(
          yield* broker.status({ delegate_run_id: start.delegate_run_id }, caller),
        ).toMatchObject({ remaining_tool_chars: 0 });
        expect(diff).not.toHaveBeenCalled();
        yield* Deferred.succeed(finish, undefined);
      }),
  );

  it.effect.each([undefined, 2000])(
    "finishes from bounded evidence without executing remaining tool calls (budget %s)",
    (maxContextChars) =>
      Effect.gen(function* () {
        const api = vi
          .fn<TextGenerators.TextGenerators["Service"]["expertTurn"]>()
          .mockReturnValueOnce(
            Effect.succeed(
              toolTurn(
                { id: "one", name: "read_file", arguments: '{"path":"src/a.ts"}' },
                { id: "two", name: "git_diff", arguments: "{}" },
              ),
            ),
          )
          .mockReturnValueOnce(Effect.succeed(assistant("Reviewed the available excerpt.")));
        const { broker, diff } = yield* setup({
          api,
          ...(maxContextChars && { maxContextChars }),
          reader: { read: () => Effect.succeed("x".repeat(60_000)) },
        });
        expect((yield* broker.run(analysis, caller)).status).toBe("completed");
        expect(diff).not.toHaveBeenCalled();
        const last = api.mock.calls[1]?.[1];
        expect(last?.tools).toEqual([]);
        expect(last?.messages.map((m) => m.role)).toEqual(["user"]);
        expect(last?.messages[0]).toMatchObject({
          text: expect.stringContaining("x".repeat((maxContextChars ?? 48_000) - 100)),
        });
        expect(last?.messages[0]).toMatchObject({ text: expect.stringContaining('"content":""') });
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
        ).toMatchObject({
          status: "failed",
          error: { code: "tool_round_limit" },
          next_action_hint: expect.stringContaining("max_tool_rounds"),
        });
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
