import {
  ContextHandoffId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  OrchestrationV2ThreadStreamItem,
  PlanId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem as ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@coop-code/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { boundedSnapshotProjection } from "@coop-code/shared/orchestrationV2BoundedSnapshot";

import {
  buildBoundedThreadStreamSnapshot,
  decideThreadResume,
  isThreadReplayRawPayloadSafe,
  makeLiveTextDeltaBatchEncoder,
  threadReplayEncodedBytes,
  THREAD_RESUME_MAX_RAW_PAYLOAD_BYTES,
  THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES,
  THREAD_RESUME_MAX_REPLAY_EVENTS,
} from "./ThreadStream.ts";
import { projectDomainEventForWire } from "./WireProjection.ts";

const NOW = DateTime.makeUnsafe("2026-09-08T00:00:00.000Z");
const THREAD_ID = ThreadId.make("thread-stream-test");
const LARGE_PROJECTABLE_OUTPUT_BYTES = 10 * 1_048_576;
const LARGE_PROJECTABLE_RAW_PAYLOAD_BYTES = 10_486_214;
const MAX_PROJECTED_DYNAMIC_REPLAY_BYTES = 2_048;

function timelineProjection(itemCount: number): OrchestrationV2ThreadProjection {
  const visibleTurnItems: OrchestrationV2ProjectedTurnItem[] = Array.from(
    { length: itemCount },
    (_, index) => {
      const id = TurnItemId.make(`item-${index}`);
      const item = {
        id,
        type: "command_execution",
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: index + 1,
        status: "completed",
        title: `Command ${index}`,
        input: `command-${index}`,
        output: `output-${index}`,
        exitCode: 0,
        startedAt: NOW,
        completedAt: NOW,
        updatedAt: NOW,
      } satisfies OrchestrationV2TurnItem;
      return {
        position: index,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        sourceItemId: id,
        item,
      };
    },
  );
  return {
    thread: {
      id: THREAD_ID,
      projectId: "project-stream-test",
      title: "Thread stream test",
      providerInstanceId: "codex",
      modelSelection: null,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: THREAD_ID,
      },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      deletedAt: null,
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: visibleTurnItems.map((row) => row.item),
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems,
    updatedAt: NOW,
  } as unknown as OrchestrationV2ThreadProjection;
}

describe("decideThreadResume", () => {
  it("replays when the event count is within the bound", () => {
    expect(
      decideThreadResume({
        afterSequence: 10,
        highWater: 20_000,
        replayEventCount: THREAD_RESUME_MAX_REPLAY_EVENTS,
        replayEncodedBytes: THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES,
      }),
    ).toEqual({
      mode: "replay",
      afterSequence: 10,
      throughSequence: 20_000,
    });
  });

  it("falls back to a snapshot when encoded replay bytes exceed the bound", () => {
    expect(
      decideThreadResume({
        afterSequence: 10,
        highWater: 11,
        replayEventCount: 1,
        replayEncodedBytes: THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES + 1,
      }),
    ).toEqual({ mode: "snapshot" });
  });

  it("falls back to a snapshot when the client cursor is ahead of the store", () => {
    expect(
      decideThreadResume({
        afterSequence: 50,
        highWater: 40,
        replayEventCount: 0,
        replayEncodedBytes: 0,
      }),
    ).toEqual({ mode: "snapshot" });
  });

  it("builds socket fallback snapshots with a bounded timeline and history cursor", () => {
    const projection = timelineProjection(80);
    // A delivered side chat digest stays "ready", which bounded snapshots keep.
    const sideChatHandoff = {
      id: ContextHandoffId.make("side-chat-handoff"),
      transferId: ContextTransferId.make("side-chat-transfer"),
      threadId: THREAD_ID,
      targetRunId: RunId.make("side-chat-run"),
      fromProviderThreadIds: [],
      toProviderThreadId: ProviderThreadId.make("side-chat-provider-thread"),
      coveredRunOrdinals: { from: 1, to: 1 },
      strategy: "manual_context",
      status: "ready",
      summaryMessageId: null,
      summaryText: "x".repeat(8_000),
      delivery: { nativeThreadId: "native", status: "inline", itemIds: [] },
      createdByProviderInstanceId: null,
      createdAt: NOW,
      updatedAt: NOW,
    } satisfies OrchestrationV2ContextHandoff;
    const snapshot = buildBoundedThreadStreamSnapshot({
      snapshotSequence: 44,
      projection: { ...projection, contextHandoffs: [sideChatHandoff] },
    });

    expect(snapshot.projection.contextHandoffs.map((handoff) => handoff.summaryText)).toEqual([""]);
    expect(snapshot.kind).toBe("snapshot");
    expect(snapshot.snapshotSequence).toBe(44);
    expect(snapshot.projection.visibleTurnItems).toHaveLength(75);
    expect(snapshot.projection.turnItems).toHaveLength(75);
    expect(snapshot.historyCursor).not.toBeNull();
    expect(snapshot.hasMoreHistory).toBe(true);
    expect(snapshot.latestLocalTurnOrdinal).toBe(80);
  });

  it("rejects a 10 MiB raw replay even when its projected form fits the wire budget", () => {
    const item = {
      id: TurnItemId.make("large-dynamic-tool"),
      type: "dynamic_tool",
      threadId: THREAD_ID,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: "Large result",
      toolName: "mcp__test__large_result",
      input: { query: "small" },
      output: { text: "x".repeat(LARGE_PROJECTABLE_OUTPUT_BYTES) },
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
    } satisfies OrchestrationV2TurnItem;
    const event = {
      id: EventId.make("large-dynamic-tool-event"),
      type: "turn-item.updated" as const,
      threadId: THREAD_ID,
      occurredAt: NOW,
      payload: item,
    };
    const rawReplay = [{ kind: "event" as const, sequence: 10, event }];
    const projectedReplay = [
      {
        kind: "event" as const,
        sequence: 10,
        event: projectDomainEventForWire(event),
      },
    ];

    const rawPayloadBytes = Buffer.byteLength(JSON.stringify(event.payload), "utf8");
    expect(rawPayloadBytes).toBe(LARGE_PROJECTABLE_RAW_PAYLOAD_BYTES);
    expect(rawPayloadBytes).toBeGreaterThan(THREAD_RESUME_MAX_RAW_PAYLOAD_BYTES);
    expect(isThreadReplayRawPayloadSafe(rawPayloadBytes)).toBe(false);
    expect(threadReplayEncodedBytes(rawReplay)).toBeGreaterThan(
      THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES,
    );
    const projectedBytes = threadReplayEncodedBytes(projectedReplay);
    expect(projectedBytes).toBeLessThanOrEqual(MAX_PROJECTED_DYNAMIC_REPLAY_BYTES);
    expect(
      decideThreadResume({
        afterSequence: 9,
        highWater: 10,
        replayEventCount: projectedReplay.length,
        replayEncodedBytes: projectedBytes,
      }),
    ).toEqual({ mode: "replay", afterSequence: 9, throughSequence: 10 });
  });
});

describe("compact bounded snapshots", () => {
  const FORK_PARENT = ThreadId.make("thread-stream-parent");
  const decodeStreamItem = Schema.decodeUnknownSync(
    Schema.toCodecJson(OrchestrationV2ThreadStreamItem),
  );
  const encodeStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadStreamItem));

  function forkProjection(): OrchestrationV2ThreadProjection {
    const base = timelineProjection(6);
    const local = base.visibleTurnItems.slice(3).map((row, index) => ({ ...row, position: index }));
    const inherited = base.visibleTurnItems.slice(0, 3).map((row, index) => {
      const item = { ...row.item, id: TurnItemId.make(`parent-${index}`), threadId: FORK_PARENT };
      return {
        position: index,
        visibility: "inherited" as const,
        sourceThreadId: FORK_PARENT,
        sourceItemId: item.id,
        item,
      };
    });
    const request = {
      ...base.turnItems[0]!,
      id: TurnItemId.make("interrupt-request"),
      type: "run_interrupt_request",
      ordinal: 0,
      message: "Stop",
    } as unknown as OrchestrationV2TurnItem;
    return {
      ...base,
      turnItems: [request, ...local.map((row) => row.item)],
      visibleTurnItems: [...inherited, ...local].map((row, position) => ({ ...row, position })),
    };
  }

  it.each([
    ["linear", () => timelineProjection(80)],
    ["fork with retained interrupt request", forkProjection],
  ])("restores the exact opted-out snapshot for %s threads", (_, makeProjection) => {
    const base = makeProjection();
    const projection = {
      ...base,
      thread: { ...base.thread, modelSelection: { instanceId: "codex", model: "gpt-5" } },
    } as OrchestrationV2ThreadProjection;
    const full = buildBoundedThreadStreamSnapshot({ snapshotSequence: 44, projection });
    const compact = buildBoundedThreadStreamSnapshot({
      snapshotSequence: 44,
      projection,
      compactTurnItems: true,
    });

    expect("turnItemsOmitLocalVisible" in full).toBe(false);
    expect(compact.turnItemsOmitLocalVisible).toBe(true);
    expect(compact.projection.turnItems.length).toBeLessThan(full.projection.turnItems.length);
    const { turnItemsOmitLocalVisible: _marker, ...compactFields } = compact;
    expect({ ...compactFields, projection: full.projection }).toEqual(full);

    const decodedFull = decodeStreamItem(JSON.parse(JSON.stringify(encodeStreamItem(full))));
    const decodedCompact = decodeStreamItem(JSON.parse(JSON.stringify(encodeStreamItem(compact))));
    if (decodedFull.kind !== "snapshot" || decodedCompact.kind !== "snapshot") {
      throw new Error("Expected snapshots");
    }
    expect(boundedSnapshotProjection(decodedCompact)).toEqual(decodedFull.projection);
  });
});

describe("makeLiveTextDeltaBatchEncoder", () => {
  const RUN_ID = RunId.make("run-delta-test");
  const NODE_ID = NodeId.make("node-delta-test");
  const MESSAGE_ID = MessageId.make("msg-delta-test");
  const REPLY_ITEM_ID = TurnItemId.make("item-reply-delta-test");
  const atMs = (offsetMs: number) => DateTime.makeUnsafe(DateTime.toEpochMillis(NOW) + offsetMs);

  const makeMessage = (
    text: string,
    options: { readonly streaming?: boolean; readonly updatedAt?: DateTime.Utc } = {},
  ): OrchestrationV2ConversationMessage => ({
    id: MESSAGE_ID,
    threadId: THREAD_ID,
    runId: RUN_ID,
    nodeId: NODE_ID,
    role: "assistant",
    text,
    attachments: [],
    streaming: options.streaming ?? true,
    createdBy: "agent",
    creationSource: "provider",
    createdAt: NOW,
    updatedAt: options.updatedAt ?? NOW,
  });

  const makeReplyItem = (
    text: string,
    options: {
      readonly streaming?: boolean;
      readonly status?: OrchestrationV2TurnItem["status"];
      readonly updatedAt?: DateTime.Utc;
      readonly completedAt?: DateTime.Utc | null;
      readonly textOmitted?: true;
    } = {},
  ): OrchestrationV2TurnItem => ({
    id: REPLY_ITEM_ID,
    type: "assistant_message",
    threadId: THREAD_ID,
    runId: RUN_ID,
    nodeId: NODE_ID,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 3,
    status: options.status ?? "running",
    title: null,
    startedAt: NOW,
    completedAt: options.completedAt ?? null,
    updatedAt: options.updatedAt ?? NOW,
    messageId: MESSAGE_ID,
    text,
    streaming: options.streaming ?? true,
    ...(options.textOmitted === true ? { textOmitted: true as const } : {}),
  });

  const eventItem = (
    sequence: number,
    event: Extract<ThreadStreamItem, { readonly kind: "event" }>["event"],
  ): Extract<ThreadStreamItem, { readonly kind: "event" }> => ({
    kind: "event",
    sequence,
    event,
  });

  it("seeds streaming state from compact snapshots and falls back on non-append edits", () => {
    const encoder = makeLiveTextDeltaBatchEncoder();
    const base = timelineProjection(0);
    const snapshot: Extract<ThreadStreamItem, { readonly kind: "snapshot" }> = {
      kind: "snapshot",
      snapshotSequence: 10,
      turnItemsOmitLocalVisible: true,
      projection: {
        ...base,
        messages: [makeMessage("Start")],
        turnItems: [],
        visibleTurnItems: [
          {
            position: 0,
            visibility: "local",
            sourceThreadId: THREAD_ID,
            sourceItemId: REPLY_ITEM_ID,
            item: makeReplyItem("", { textOmitted: true }),
          },
        ],
      },
    };
    const t1 = atMs(100);
    const batch1 = encoder([
      snapshot,
      eventItem(11, {
        id: EventId.make("s1"),
        type: "message.updated",
        threadId: THREAD_ID,
        occurredAt: t1,
        payload: makeMessage("Start+more", { updatedAt: t1 }),
      }),
      eventItem(12, {
        id: EventId.make("s2"),
        type: "turn-item.updated",
        threadId: THREAD_ID,
        occurredAt: t1,
        payload: makeReplyItem("Start+more", { updatedAt: t1 }),
      }),
    ]);
    expect(batch1).toHaveLength(2);
    expect(batch1[1]).toEqual({
      kind: "text-delta",
      sequence: 12,
      target: "message",
      id: MESSAGE_ID,
      mirrorItemId: REPLY_ITEM_ID,
      offset: 5,
      chunk: "+more",
      occurredAt: t1,
    });

    const batch2 = encoder([
      eventItem(13, {
        id: EventId.make("s3"),
        type: "message.updated",
        threadId: THREAD_ID,
        occurredAt: t1,
        payload: makeMessage("Rewritten", { updatedAt: t1 }),
      }),
    ]);
    expect(batch2[0]?.kind).toBe("event");
  });

  it("emits deltas for turn items and plans, and falls back on non-append or metadata edits", () => {
    const encoder = makeLiveTextDeltaBatchEncoder();
    const reasoningId = TurnItemId.make("item-reasoning-delta");
    const planId = PlanId.make("plan-delta");
    const t1 = atMs(100);
    const t2 = atMs(200);
    const makeReasoning = (
      text: string,
      overrides: Partial<Extract<OrchestrationV2TurnItem, { readonly type: "reasoning" }>> = {},
    ): Extract<OrchestrationV2TurnItem, { readonly type: "reasoning" }> => ({
      id: reasoningId,
      type: "reasoning",
      threadId: THREAD_ID,
      runId: RUN_ID,
      nodeId: NODE_ID,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: null,
      startedAt: NOW,
      completedAt: null,
      updatedAt: NOW,
      text,
      streaming: true,
      ...overrides,
    });
    const makePlan = (
      markdown: string,
      overrides: Partial<
        Extract<OrchestrationV2PlanArtifact, { readonly kind: "proposed_plan" }>
      > = {},
    ): Extract<OrchestrationV2PlanArtifact, { readonly kind: "proposed_plan" }> => ({
      id: planId,
      threadId: THREAD_ID,
      runId: RUN_ID,
      nodeId: NODE_ID,
      kind: "proposed_plan",
      status: "draft",
      markdown,
      ...overrides,
    });

    const seeded = encoder([
      eventItem(1, {
        id: EventId.make("r1"),
        type: "turn-item.updated",
        threadId: THREAD_ID,
        occurredAt: NOW,
        payload: makeReasoning("Step 1"),
      }),
      eventItem(2, {
        id: EventId.make("p1"),
        type: "plan.updated",
        threadId: THREAD_ID,
        occurredAt: NOW,
        payload: makePlan("# Plan"),
      }),
    ]);
    expect(seeded.map((item) => item.kind)).toEqual(["event", "event"]);

    const appended = encoder([
      eventItem(3, {
        id: EventId.make("r2"),
        type: "turn-item.updated",
        threadId: THREAD_ID,
        occurredAt: t1,
        payload: makeReasoning("Step 1 -> 2", { updatedAt: t1 }),
      }),
      eventItem(4, {
        id: EventId.make("p2"),
        type: "plan.updated",
        threadId: THREAD_ID,
        occurredAt: t1,
        payload: makePlan("# Plan\n- A"),
      }),
    ]);
    expect(appended).toEqual([
      {
        kind: "text-delta",
        sequence: 3,
        target: "turn-item",
        id: reasoningId,
        offset: 6,
        chunk: " -> 2",
        occurredAt: t1,
      },
      {
        kind: "text-delta",
        sequence: 4,
        target: "plan",
        id: planId,
        offset: 6,
        chunk: "\n- A",
        occurredAt: t1,
      },
    ]);

    const fallbacks = encoder([
      eventItem(5, {
        id: EventId.make("r3"),
        type: "turn-item.updated",
        threadId: THREAD_ID,
        occurredAt: t2,
        payload: makeReasoning("Step 1 -> 2 -> 3", { title: "Thinking", updatedAt: t2 }),
      }),
      eventItem(6, {
        id: EventId.make("p3"),
        type: "plan.updated",
        threadId: THREAD_ID,
        occurredAt: t2,
        payload: makePlan("# Rewritten"),
      }),
      eventItem(7, {
        id: EventId.make("p4"),
        type: "plan.updated",
        threadId: THREAD_ID,
        occurredAt: t2,
        payload: makePlan("# Rewritten\n- B", { detailInTurnItem: true }),
      }),
    ]);
    expect(fallbacks.map((item) => item.kind)).toEqual(["event", "event", "event"]);
  });
});
