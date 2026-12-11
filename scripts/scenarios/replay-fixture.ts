import { ProviderDriverKind, ProviderInstanceId, ThreadId } from "@coop-code/contracts";
import * as HostProcess from "@coop-code/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { COOP_CODE_HOME } from "../e2e.config.ts";
import { type CoopThread, makeState, rpcClient, runPromise, test } from "./coop.ts";

const decodeThread = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ threadId: ThreadId })),
);
type StartReplay = (project: string, title: string, prompt: string) => Promise<CoopThread>;

export const replayTest = (fixture: "command-output" | "approval" | "showcase" | "working") =>
  test.extend<{ replayThread: StartReplay }>({
    replayThread: ({ app }, use) =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(COOP_CODE_HOME, app.baseUrl ?? "");
          const firstConfig = yield* Stream.runHead(client["subscribeServerConfig"]({})).pipe(
            Effect.flatMap((event) =>
              event._tag === "Some" && event.value.type === "snapshot"
                ? Effect.succeed(event.value.config)
                : Effect.die(new Error("Missing initial server config snapshot")),
            ),
          );
          const { settings } = firstConfig;
          const path = yield* Path.Path;
          const agent = yield* path.fromFileUrl(
            new URL("../../apps/server/scripts/dev-replay-agent.ts", import.meta.url),
          );
          const transcript = path.join(
            path.dirname(agent),
            "dev-replay-agent-fixtures",
            fixture + ".ndjson",
          );
          const instanceId = ProviderInstanceId.make("scenario-replay-" + fixture);
          const model = "showcase";
          const supervised = fixture !== "command-output";
          const defaultForDraft = fixture === "showcase" || fixture === "working";
          const commandArgs =
            fixture === "working"
              ? [
                  yield* path.fromFileUrl(
                    new URL("../fixtures/held-acp-agent.mjs", import.meta.url),
                  ),
                ]
              : [agent, "--transcript", transcript];
          yield* Effect.acquireRelease(
            client["server.updateSettings"]({
              patch: {
                ...(supervised ? { defaultRuntimeMode: "approval-required" } : {}),
                ...(defaultForDraft ? { defaultModelSelection: { instanceId, model } } : {}),
              },
              providerInstanceMutation: {
                operation: "create",
                instanceId,
                instance: {
                  driver: ProviderDriverKind.make("acpRegistry"),
                  enabled: true,
                  displayName: "Scenario Replay",
                  config: {
                    source: "local",
                    commandPath: yield* HostProcess.ExecutablePath,
                    commandArgs,
                    customModels: [model],
                  },
                },
              },
            }),
            () =>
              client["server.updateSettings"]({
                patch: {
                  ...(supervised ? { defaultRuntimeMode: settings.defaultRuntimeMode } : {}),
                  ...(defaultForDraft
                    ? { defaultModelSelection: settings.defaultModelSelection }
                    : {}),
                },
                providerInstanceMutation: { operation: "remove", instanceId },
              }).pipe(Effect.orDie),
          );
          // CLI model validation reads the live catalog after the settings watcher reconciles it.
          yield* client.subscribeServerConfig({}).pipe(
            Stream.filter((event) => {
              const providers =
                event.type === "snapshot"
                  ? event.config.providers
                  : event.type === "providerStatuses"
                    ? event.payload.providers
                    : [];
              return providers.some(
                (p) =>
                  p.instanceId === instanceId &&
                  p.installed &&
                  p.models.some((m) => m.slug === model),
              );
            }),
            Stream.runHead,
            Effect.timeout("60 seconds"),
          );
          const { cli } = makeState(COOP_CODE_HOME);
          yield* Effect.promise(() =>
            use((project, title, prompt) =>
              runPromise(
                cli(
                  [
                    "thread",
                    "start",
                    project,
                    "-",
                    "--title",
                    title,
                    "--provider",
                    instanceId,
                    "--model",
                    model,
                    ...(fixture === "working" ? [] : ["--wait"]),
                    "--json",
                  ],
                  fixture === "approval" ? [2] : [0],
                  prompt,
                ).pipe(Effect.flatMap(({ stdout }) => decodeThread(stdout))),
              ),
            ),
          );
        }).pipe(Effect.scoped),
      ),
  });
