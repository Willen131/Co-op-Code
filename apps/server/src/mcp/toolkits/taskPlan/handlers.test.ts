import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@coop-code/contracts";
import * as IdAllocator from "@coop-code/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer, Tool } from "effect/ai";

import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import * as TaskPlanHandlers from "./handlers.ts";
import { TaskPlanParameters, TaskPlanTool, TaskPlanToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:task-plan");
const threadId = ThreadId.make("thread:task-plan");
const otherThreadId = ThreadId.make("thread:task-plan-other");

const makePersistenceLayer = () => {
  const db = SqlitePersistence.layerMemory;
  const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(Layer.provide(db));
  const sink = EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, db)));
  return Layer.mergeAll(stores, sink, IdAllocator.layer);
};

const seedThread = (id: ThreadId) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const sink = yield* EventSink.EventSinkV2;
    const event: OrchestrationV2DomainEvent = {
      id: EventId.make(`event:create:${id}`),
      type: "thread.created",
      threadId: id,
      providerInstanceId: ProviderInstanceId.make("codex"),
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id,
        projectId: ProjectId.make("project:task-plan"),
        title: `Thread ${id}`,
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        branchPullRequest: null,
        activeOrderKey: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        deletedAt: null,
        settledAt: null,
        settledOverride: null,
        lastVisitedAt: null,
        snoozedUntil: null,
        pinnedAt: null,
        pinOrderKey: null,
        tags: [],
      },
    };
    yield* sink.write({ events: [event] });
  });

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

it.effect("publishes authoritative replace & merge plans isolated to caller thread", () =>
  Effect.gen(function* () {
    yield* seedThread(threadId);
    yield* seedThread(otherThreadId);
    const server = yield* McpServer.McpServer;
    expect(server.tools.some(({ tool }) => tool.name === "task_plan")).toBe(true);

    const toolkit = yield* TaskPlanToolkit;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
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
          { id: "2", title: "Verify", status: "in_progress" },
        ],
      }),
    ).toBe("ok");

    const afterReplace = yield* projections.getThreadRecords(threadId, ["plans", "turnItems"]);
    const plan1 = afterReplace.plans.find((plan) => plan.kind === "todo_list");
    expect(
      plan1?.kind === "todo_list"
        ? plan1.steps.map(({ id, text, status }) => ({ id, text, status }))
        : [],
    ).toEqual([
      { id: "1", text: "Setup", status: "completed" },
      { id: "2", text: "Verify", status: "running" },
    ]);
    expect(
      afterReplace.turnItems.some((item) => item.type === "todo_list" && item.planId === plan1?.id),
    ).toBe(true);

    expect(
      yield* call({
        mode: "merge",
        steps: [
          { id: "2", title: "Verify", status: "completed" },
          { id: "3", title: "Ship", status: "pending" },
        ],
      }),
    ).toBe("ok");

    const afterMerge = yield* projections.getThreadRecords(threadId, ["plans", "turnItems"]);
    const plan2 = afterMerge.plans.find((plan) => plan.kind === "todo_list");
    expect(plan2?.id).toBe(plan1?.id);
    expect(
      plan2?.kind === "todo_list"
        ? plan2.steps.map(({ id, text, status }) => ({ id, text, status }))
        : [],
    ).toEqual([
      { id: "1", text: "Setup", status: "completed" },
      { id: "2", text: "Verify", status: "completed" },
      { id: "3", text: "Ship", status: "pending" },
    ]);

    const otherThreadRecords = yield* projections.getThreadRecords(otherThreadId, [
      "plans",
      "turnItems",
    ]);
    expect(otherThreadRecords.plans).toEqual([]);
    expect(otherThreadRecords.turnItems).toEqual([]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        McpHttpServer.layerTaskPlanToolkit,
        McpToolAccess.HandlersLayer.layer(TaskPlanHandlers.layer),
      ).pipe(
        Layer.provideMerge(makePersistenceLayer()),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(threadScopeLayer),
      ),
    ),
  ),
);

it.effect("rejects task_plan calls without thread caller context", () =>
  Effect.gen(function* () {
    const toolkit = yield* TaskPlanToolkit;
    const parts = yield* toolkit
      .handle("task_plan", { steps: [{ title: "Blocked", status: "pending" }] })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(parts.at(-1)?.isFailure).toBe(true);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        McpHttpServer.layerTaskPlanToolkit,
        McpToolAccess.HandlersLayer.layer(TaskPlanHandlers.layer),
      ).pipe(
        Layer.provideMerge(makePersistenceLayer()),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId,
            requestNamespace: "external:client",
            thread: undefined,
            client: undefined,
            capabilities: new Set(["orchestration" as const]),
            issuedAt: 0,
          }),
        ),
      ),
    ),
  ),
);
