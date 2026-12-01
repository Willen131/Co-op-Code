import { ProviderDriverKind, ProviderInstanceId } from "@coop-code/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { APP_DIR, COOP_CODE_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./coop.ts";

const decodeThread = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ threadId: Schema.String })),
);

test("Find highlights a row with 200,000 matches", WEB, async ({ coop, app, screen, browser }) => {
  const update = JSON.stringify({
    type: "emit_inbound",
    frame: {
      kind: "notification",
      method: "session/update",
      params: {
        sessionId: "<session>",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "zx".repeat(20_000) },
        },
      },
    },
  });
  const transcript = [
    JSON.stringify({
      type: "expect_outbound",
      frame: { kind: "request", method: "session/prompt" },
    }),
    ...Array<string>(10).fill(update),
    JSON.stringify({
      type: "emit_inbound",
      frame: { kind: "response", method: "session/prompt", result: { stopReason: "end_turn" } },
    }),
  ].join("\n");
  const project = await coop.project("find-proof", { "find.ndjson": transcript });
  const thread = await runPromise(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const client = yield* rpcClient(COOP_CODE_HOME, app.baseUrl ?? "");
      const instanceId = ProviderInstanceId.make("find-large-row");
      yield* Effect.acquireRelease(
        client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "create",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("acpRegistry"),
              enabled: true,
              displayName: "Find fixture",
              config: {
                source: "local",
                commandPath: process.execPath,
                commandArgs: [
                  path.join(APP_DIR, "apps/server/scripts/dev-replay-agent.ts"),
                  "--transcript",
                  path.join(project, "find.ndjson"),
                ],
                customModels: ["showcase"],
              },
            },
          },
        }),
        () =>
          client["server.updateSettings"]({
            patch: {},
            providerInstanceMutation: { operation: "remove", instanceId },
          }).pipe(Effect.orDie),
      );
      yield* client.subscribeServerConfig({}).pipe(
        Stream.filter((event) =>
          (event.type === "snapshot"
            ? event.config.providers
            : event.type === "providerStatuses"
              ? event.payload.providers
              : []
          ).some((provider) => provider.instanceId === instanceId && provider.installed),
        ),
        Stream.runHead,
        Effect.timeout("60 seconds"),
      );
      const result = yield* makeState(COOP_CODE_HOME).cli([
        "thread",
        "start",
        project,
        "Find proof",
        "--title",
        "Large row proof",
        "--provider",
        instanceId,
        "--model",
        "showcase",
        "--wait",
        "--json",
      ]);
      return yield* decodeThread(result.stdout);
    }).pipe(Effect.scoped),
  );
  await coop.open(thread);
  await expect(screen.getByRole("button", "Fork from this response")).toBeVisible();
  await browser.keyboard.press("Control+f");
  const find = screen.getByRole("searchbox", "Find in thread");
  await find.fill("z");
  const count = browser.locator("[data-thread-find-bar] span[aria-hidden]");
  await expect(count).toHaveText(/^[1-9]\d*\/200000$/, { timeout: 60_000 });
  await expect
    .poll(() =>
      browser.evaluate<number>('CSS.highlights.get("coop-thread-find-active")?.size ?? 0'),
    )
    .toBe(1);
  const painted = await browser.evaluate<number>(
    'CSS.highlights.get("coop-thread-find")?.size ?? 0',
  );
  expect(painted).toBeGreaterThan(0);
  expect(painted).toBeLessThan(5000);
  await app.screenshot("large-row-find");
});
