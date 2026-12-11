import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import { servicePreflightCommand } from "./servicePreflight.ts";

const runPreflightCli = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* Command.runWith(servicePreflightCommand, { version: "0.0.0" })(args);
    return (yield* TestConsole.logLines).map(String);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, TestConsole.layer)));

it.effect("prints structured JSON blocking an unsupported launcher protocol", () =>
  Effect.gen(function* () {
    const lines = yield* runPreflightCli([
      "--database-path",
      "/nonexistent/statev2.sqlite",
      "--launcher-protocol",
      "1",
    ]);
    assert.strictEqual(lines.length, 1);
    const parsed = JSON.parse(lines[0]!) as {
      readonly status: string;
      readonly reason?: string;
    };
    assert.strictEqual(parsed.status, "blocked");
    assert.include(parsed.reason ?? "", "protocol 1");
  }),
);
