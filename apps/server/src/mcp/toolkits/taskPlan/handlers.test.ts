import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@coop-code/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer, Tool } from "effect/ai";

import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import * as TaskPlanHandlers from "./handlers.ts";
import { TaskPlanParameters, TaskPlanTool, TaskPlanToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:task-plan");
const threadId = ThreadId.make("thread:task-plan");

const threadScopeLayer = Layer.succeed(McpInvocationContext.McpInvocationContext, {
  environmentId,
  requestNamespace: "provider:task-plan",
  thread: {
    threadId,
    providerSessionId: "provider:task-plan",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
});

const decodeParams = Schema.decodeUnknownSync(TaskPlanParameters);

it("validates task_plan parameters and rejects invalid status", () => {
  expect(
    decodeParams({
      mode: "replace",
      steps: [{ id: "s1", title: "Inspect", status: "completed", detail: "Done" }],
    }),
  ).toEqual({
    mode: "replace",
    steps: [{ id: "s1", title: "Inspect", status: "completed", detail: "Done" }],
  });

  expect(
    decodeParams({
      mode: "merge",
      steps: [{ title: "Run tests", status: "in_progress" }],
    }),
  ).toEqual({
    mode: "merge",
    steps: [{ title: "Run tests", status: "in_progress" }],
  });

  expect(() =>
    decodeParams({
      steps: [{ title: "Bad", status: "done" }],
    }),
  ).toThrow();
});

it("annotates task_plan as read-only, non-destructive, and hidden from outside clients", () => {
  expect(Context.get(TaskPlanTool.annotations, Tool.Readonly)).toBe(true);
  expect(Context.get(TaskPlanTool.annotations, Tool.Destructive)).toBe(false);
  expect(Context.getOrUndefined(TaskPlanTool.annotations, McpSchema.EnabledWhen)).toBe(
    McpInvocationContext.hiddenFromOutsideClients,
  );
});

it("lists task_plan directly in McpToolExposure without prior tool_search", () => {
  const exposure = McpToolExposure.make(
    () => [{ name: "task_plan", description: TaskPlanTool.description ?? "" }],
    () => Effect.void,
  );
  expect(exposure.isListed("session:new", "task_plan")).toBe(true);
});

it.effect("registers task_plan on McpServer and returns ok for thread callers", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools.some(({ tool }) => tool.name === "task_plan")).toBe(true);

    const toolkit = yield* TaskPlanToolkit;
    const call = (params: Parameters<typeof toolkit.handle<"task_plan">>[1]) =>
      toolkit.handle("task_plan", params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
      );

    expect(
      yield* call({
        mode: "replace",
        steps: [
          { id: "1", title: "Setup", status: "completed", detail: "Ready" },
          { title: "Verify", status: "pending" },
        ],
      }),
    ).toBe("ok");

    expect(
      yield* call({
        mode: "merge",
        steps: [{ id: "1", title: "Setup", status: "failed" }],
      }),
    ).toBe("ok");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        McpHttpServer.layerTaskPlanToolkit,
        McpToolAccess.HandlersLayer.layer(TaskPlanHandlers.layer),
      ).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(threadScopeLayer),
      ),
    ),
  ),
);
