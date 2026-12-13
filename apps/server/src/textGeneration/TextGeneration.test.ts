import { it } from "@effect/vitest";
import {
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@coop-code/contracts";
import type { ProviderInstance } from "@coop-code/provider-core/server/driver";
import type { ProviderTextGeneration } from "@coop-code/provider-core/server/textGeneration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect } from "vite-plus/test";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "./TextGeneration.ts";
import * as TextGenerators from "./TextGenerators.ts";

const CODEX_ID = ProviderInstanceId.make("codex");
const CLAUDE_ID = ProviderInstanceId.make("claudeAgent");
const DEEPSEEK_ID = ProviderInstanceId.make("deepseek");

function makeProviderSnapshot(
  instanceId: ProviderInstanceId,
  driver: string,
  enabled: boolean,
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make(driver),
    supportsTextGeneration: true,
    enabled,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    availability: "available",
    checkedAt: "2026-07-27T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
}

function makeProviderInstance(
  snapshot: ServerProvider,
  recordCall: (op: string, selection: ModelSelection) => void,
): ProviderInstance {
  const textGeneration: ProviderTextGeneration = {
    generateCommitMessage: (input) => {
      recordCall("generateCommitMessage", input.modelSelection);
      return Effect.succeed({ subject: "agent commit", body: "" });
    },
    generatePrContent: (input) => {
      recordCall("generatePrContent", input.modelSelection);
      return Effect.succeed({ title: "agent pr", body: "" });
    },
    generateBranchName: (input) => {
      recordCall("generateBranchName", input.modelSelection);
      return Effect.succeed({ branch: "agent-branch" });
    },
    generateThreadTitle: (input) => {
      recordCall("generateThreadTitle", input.modelSelection);
      return Effect.succeed({ title: "agent title" });
    },
    generateReviewGuide: (input) => {
      recordCall("generateReviewGuide", input.modelSelection);
      return Effect.succeed({ stops: [] });
    },
    generateTranscriptionPostProcessing: (input) => {
      recordCall("generateTranscriptionPostProcessing", input.modelSelection);
      return Effect.succeed({ transcription: "agent cleaned" });
    },
  };
  return {
    snapshot: { getSnapshot: Effect.succeed(snapshot) },
    textGeneration,
  } as unknown as ProviderInstance;
}

it.effect(
  "routes all five pure text ops to enabled textGenerator defaultModel and isolates reviewGuide to coding agents",
  () =>
    Effect.gen(function* () {
      const agentCalls: Array<{ readonly op: string; readonly selection: ModelSelection }> = [];
      const generatorCalls: Array<{ readonly op: string; readonly selection: ModelSelection }> = [];

      const codex = makeProviderInstance(makeProviderSnapshot(CODEX_ID, "codex", false), (op, s) =>
        agentCalls.push({ op, selection: s }),
      );
      const claude = makeProviderInstance(
        makeProviderSnapshot(CLAUDE_ID, "claudeAgent", true),
        (op, s) => agentCalls.push({ op, selection: s }),
      );
      const instances = new Map<ProviderInstanceId, ProviderInstance>([
        [CODEX_ID, codex],
        [CLAUDE_ID, claude],
      ]);

      const service = yield* TextGeneration.TextGeneration.pipe(
        Effect.provide(
          Layer.effect(TextGeneration.TextGeneration, TextGeneration.make).pipe(
            Layer.provide(
              ServerSettings.layerTest({
                providerInstances: {
                  [CODEX_ID]: {
                    driver: ProviderDriverKind.make("codex"),
                    enabled: false,
                    config: {},
                  },
                },
                textGenerators: {
                  [DEEPSEEK_ID]: {
                    kind: "openaiCompatible",
                    label: "DeepSeek",
                    baseUrl: "https://api.deepseek.com",
                    defaultModel: "deepseek-chat",
                    apiKey: "test-key",
                    enabled: true,
                  },
                },
              }),
            ),
            Layer.provide(
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                listInstances: Effect.succeed([...instances.values()]),
                getInstance: (id) => Effect.succeed(instances.get(id)),
              }),
            ),
            Layer.provide(
              Layer.mock(ProviderInstallationGate.ProviderInstallationGate)({
                execute: (_id, effect) => effect,
              }),
            ),
            Layer.provide(
              Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
                resolveLink: () => Effect.die("unused"),
              }),
            ),
            Layer.provide(
              Layer.mock(TextGenerators.TextGenerators)({
                runner: (id) =>
                  Effect.succeed(
                    id === DEEPSEEK_ID
                      ? (request) => {
                          generatorCalls.push({
                            op: request.operation,
                            selection: request.modelSelection,
                          });
                          switch (request.operation) {
                            case "generateCommitMessage":
                              return Effect.succeed({ subject: "ds commit", body: "" } as never);
                            case "generatePrContent":
                              return Effect.succeed({ title: "ds pr", body: "" } as never);
                            case "generateBranchName":
                              return Effect.succeed({ branch: "ds-branch" } as never);
                            case "generateThreadTitle":
                              return Effect.succeed({ title: "ds title" } as never);
                            default:
                              return Effect.succeed({ transcription: "ds cleaned" } as never);
                          }
                        }
                      : undefined,
                  ),
              }),
            ),
          ),
        ),
      );

      const disabledCodex = { instanceId: CODEX_ID, model: "gpt-5.4-mini" };
      yield* service.generateCommitMessage({
        cwd: "/repo",
        branch: "main",
        stagedSummary: "1 file",
        stagedPatch: "+a",
        modelSelection: disabledCodex,
      });
      yield* service.generatePrContent({
        cwd: "/repo",
        baseBranch: "main",
        headBranch: "feat",
        commitSummary: "c1",
        diffSummary: "1 file",
        diffPatch: "+a",
        modelSelection: disabledCodex,
      });
      yield* service.generateBranchName({
        cwd: "/repo",
        message: "fix login",
        modelSelection: disabledCodex,
      });
      yield* service.generateThreadTitle({
        cwd: "/repo",
        message: "fix login",
        linkedContext: "",
        modelSelection: disabledCodex,
      });
      yield* service.generateTranscriptionPostProcessing({
        cwd: "/repo",
        prompt: "clean this",
        modelSelection: disabledCodex,
      });

      expect(generatorCalls).toEqual([
        {
          op: "generateCommitMessage",
          selection: { instanceId: DEEPSEEK_ID, model: "deepseek-chat" },
        },
        { op: "generatePrContent", selection: { instanceId: DEEPSEEK_ID, model: "deepseek-chat" } },
        {
          op: "generateBranchName",
          selection: { instanceId: DEEPSEEK_ID, model: "deepseek-chat" },
        },
        {
          op: "generateThreadTitle",
          selection: { instanceId: DEEPSEEK_ID, model: "deepseek-chat" },
        },
        {
          op: "generateTranscriptionPostProcessing",
          selection: { instanceId: DEEPSEEK_ID, model: "deepseek-chat" },
        },
      ]);
      expect(agentCalls).toEqual([]);

      // Review guides must stay isolated on coding agents even when DeepSeek is enabled or passed directly.
      for (const inputSelection of [
        disabledCodex,
        { instanceId: DEEPSEEK_ID, model: "deepseek-chat" },
      ]) {
        yield* service.generateReviewGuide({
          cwd: "/repo",
          number: 1,
          title: "PR",
          description: "",
          baseBranch: "main",
          baseCommit: "abc",
          settledReview: "",
          modelSelection: inputSelection,
        });
      }
      expect(agentCalls).toEqual([
        {
          op: "generateReviewGuide",
          selection: { instanceId: CLAUDE_ID, model: "claude-haiku-5-5" },
        },
        {
          op: "generateReviewGuide",
          selection: { instanceId: CLAUDE_ID, model: "claude-haiku-5-5" },
        },
      ]);
      expect(generatorCalls).toHaveLength(5);
    }),
);
