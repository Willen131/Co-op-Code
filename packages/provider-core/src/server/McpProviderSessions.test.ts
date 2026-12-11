import { ThreadId } from "@coop-code/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  layer,
  MAX_KEPT_TOOL_RESULT_BYTES,
  MAX_KEPT_TOOL_RESULTS,
  McpProviderSessions,
} from "./McpProviderSessions.ts";

const threadId = ThreadId.make("thread-1");

it.effect("caps kept tool results at 64 entries per thread", () =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions;
    for (let index = 0; index < MAX_KEPT_TOOL_RESULTS + 5; index += 1) {
      yield* sessions.recordToolResult(threadId, "take_screenshot", { index }, { index });
    }
    assert.equal(
      yield* sessions.takeToolResult(threadId, "take_screenshot", { index: 0 }),
      undefined,
    );
    assert.equal(
      yield* sessions.takeToolResult(threadId, "take_screenshot", { index: 4 }),
      undefined,
    );
    assert.deepEqual(yield* sessions.takeToolResult(threadId, "take_screenshot", { index: 5 }), {
      index: 5,
    });
    assert.deepEqual(
      yield* sessions.takeToolResult(threadId, "take_screenshot", {
        index: MAX_KEPT_TOOL_RESULTS + 4,
      }),
      { index: MAX_KEPT_TOOL_RESULTS + 4 },
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("evicts oldest tool results and same-input siblings beyond 32 MiB", () =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions;
    const chunk = "a".repeat(12 * 1024 * 1024);
    assert.equal(MAX_KEPT_TOOL_RESULT_BYTES, 32 * 1024 * 1024);

    // Two entries share the same input; evicting the oldest drops both siblings together.
    yield* sessions.recordToolResult(threadId, "browser_shot", { tab: 1 }, { image: chunk, n: 1 });
    yield* sessions.recordToolResult(threadId, "browser_shot", { tab: 2 }, { image: chunk, n: 2 });
    yield* sessions.recordToolResult(threadId, "browser_shot", { tab: 1 }, { small: true });
    yield* sessions.recordToolResult(threadId, "browser_shot", { tab: 3 }, { image: chunk, n: 3 });

    assert.equal(yield* sessions.takeToolResult(threadId, "browser_shot", { tab: 1 }), undefined);
    assert.deepEqual(yield* sessions.takeToolResult(threadId, "browser_shot", { tab: 2 }), {
      image: chunk,
      n: 2,
    });
    assert.deepEqual(yield* sessions.takeToolResult(threadId, "browser_shot", { tab: 3 }), {
      image: chunk,
      n: 3,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("ignores stale-epoch tool results after clearToolResults", () =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions;
    const epoch = yield* sessions.toolResultEpoch(threadId);
    yield* sessions.clearToolResults(threadId);
    yield* sessions.recordToolResult(threadId, "read_file", { p: "a" }, { ok: true }, { epoch });
    assert.equal(yield* sessions.takeToolResult(threadId, "read_file", { p: "a" }), undefined);
  }).pipe(Effect.provide(layer)),
);
