// @effect-diagnostics nodeBuiltinImport:off - test constructs a mock EventEmitter child handle.
import type * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { expect, vi } from "vite-plus/test";

import { awaitDetachedSpawn } from "./windowsVerbatimSpawn.ts";

it.effect("reports a synchronous spawn exception as a failure", () =>
  Effect.gen(function* () {
    const error = new Error("invalid spawn options");
    const result = yield* awaitDetachedSpawn(() => {
      throw error;
    }).pipe(Effect.result);
    expect(result).toMatchObject({ _tag: "Failure", failure: error });
  }),
);

it.effect("removes listeners and unrefs child when interrupted before spawn", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const child = Object.assign(new NodeEvents.EventEmitter(), {
      unref: vi.fn(),
    }) as unknown as NodeChildProcess.ChildProcess;
    child.on("newListener", () => {
      if (child.listenerCount("error") + child.listenerCount("spawn") >= 1) {
        queueMicrotask(() => {
          if (child.listenerCount("error") === 1 && child.listenerCount("spawn") === 1) {
            Deferred.doneUnsafe(started, Exit.void);
          }
        });
      }
    });
    const fiber = yield* awaitDetachedSpawn(() => child).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    expect(child.listenerCount("error")).toBe(1);
    expect(child.listenerCount("spawn")).toBe(1);
    yield* Fiber.interrupt(fiber);
    expect(child.listenerCount("error")).toBe(0);
    expect(child.listenerCount("spawn")).toBe(0);
    expect(child.unref).toHaveBeenCalledOnce();
  }),
);
