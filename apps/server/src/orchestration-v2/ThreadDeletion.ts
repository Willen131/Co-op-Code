import { EVENT_LOG_DELETED_THROUGH } from "../persistence/OrchestrationEventStore.ts";
import * as DateTime from "effect/DateTime";
import { EventId, MessageId, ThreadId, TurnItemId } from "@coop-code/contracts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type {
  CommandId,
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
} from "@coop-code/contracts";
import * as Effect from "effect/Effect";

import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import type * as IdAllocator from "@coop-code/provider-core/server/IdAllocator";

export interface ThreadDeletionPlan {
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
}

export const planThreadDeletion = Effect.fn("ThreadDeletion.planThreadDeletion")(function* (input: {
  readonly command: Extract<OrchestrationV2Command, { readonly type: "thread.delete" }>;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "attempts" | "nodes" | "runtimeRequests" | "subagents" | "providerSessions"
  >;
  readonly attachmentIds: ReadonlyArray<string>;
  readonly now: DateTime.Utc;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
}): Effect.fn.Return<ThreadDeletionPlan, IdAllocator.IdAllocatorV2Error> {
  const { command, projection, now, idAllocator } = input;
  const events: Array<OrchestrationV2DomainEvent> = [];
  const effects: Array<PendingOrchestrationEffectV2> = [];
  const emitEvent = Effect.fn("ThreadDeletion.emitEvent")(function* <
    Event extends OrchestrationV2DomainEvent,
  >(event: Omit<Event, "id">) {
    const id = yield* idAllocator.allocate.event({
      threadId: event.threadId,
      commandId: command.commandId,
    });
    events.push({ ...event, id } as Event);
  });

  yield* emitEvent({
    type: "thread.deleted",
    threadId: command.threadId,
    providerInstanceId: projection.thread.providerInstanceId,
    occurredAt: now,
    payload: {
      ...projection.thread,
      deletedAt: projection.thread.deletedAt ?? now,
      titleRegeneration: null,
      updatedAt: now,
    },
  });

  const runsById = new Map(projection.runs.map((run) => [run.id, run]));
  const activeRunById = new Map(
    projection.runs
      .filter((run) =>
        ["preparing", "queued", "starting", "running", "waiting"].includes(run.status),
      )
      .map((run) => [run.id, run]),
  );
  for (const run of activeRunById.values()) {
    const cancelled = {
      ...run,
      status: "cancelled" as const,
      queuePosition: null,
      completedAt: now,
    };
    runsById.set(run.id, cancelled);
    yield* emitEvent({
      type: "run.updated",
      threadId: command.threadId,
      runId: run.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: cancelled,
    });
  }
  for (const attempt of projection.attempts) {
    const run = activeRunById.get(attempt.runId);
    if (run === undefined || (attempt.status !== "pending" && attempt.status !== "running")) {
      continue;
    }
    yield* emitEvent({
      type: "run-attempt.updated",
      threadId: command.threadId,
      runId: attempt.runId,
      nodeId: attempt.rootNodeId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...attempt, status: "cancelled", completedAt: now },
    });
  }
  for (const node of projection.nodes) {
    const run = node.runId === null ? undefined : activeRunById.get(node.runId);
    if (run === undefined || !["pending", "running", "waiting"].includes(node.status)) {
      continue;
    }
    yield* emitEvent({
      type: "node.updated",
      threadId: command.threadId,
      runId: run.id,
      nodeId: node.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...node, status: "cancelled", completedAt: now },
    });
  }
  for (const request of projection.runtimeRequests.filter(
    (request) => request.status === "pending",
  )) {
    yield* emitEvent({
      type: "runtime-request.updated",
      threadId: command.threadId,
      nodeId: request.nodeId,
      occurredAt: now,
      payload: {
        ...request,
        status: "cancelled",
        responseCapability: { type: "not_resumable", reason: "The thread was deleted." },
        resolvedAt: now,
      },
    });
  }

  const tasksByRun = Map.groupBy(
    projection.subagents.filter((task) => task.origin === "app_owned" && task.runId !== null),
    (task) => task.runId!,
  );
  const cohortRunIds = new Set([
    ...projection.runs.filter((run) => run.delegatedCompletion !== undefined).map((run) => run.id),
    ...tasksByRun.keys(),
  ]);
  for (const parentRunId of cohortRunIds) {
    const parentRun = runsById.get(parentRunId);
    if (parentRun === undefined) continue;
    const cohort = parentRun.delegatedCompletion;
    yield* emitEvent({
      type: "run.updated",
      threadId: parentRun.threadId,
      runId: parentRun.id,
      ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...parentRun,
        delegatedCompletion: {
          disposition: "disposed",
          nextGeneration: cohort?.nextGeneration ?? 1,
          delivery: null,
        },
      },
    });
    for (const task of tasksByRun.get(parentRunId) ?? []) {
      if (
        task.completionDelivery?.state === "acknowledged" ||
        task.completionDelivery?.state === "delivered" ||
        task.completionDelivery?.state === "disposed"
      ) {
        continue;
      }
      yield* emitEvent({
        type: "subagent.updated",
        threadId: parentRun.threadId,
        runId: parentRunId,
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: {
          ...task,
          completionDelivery: { state: "disposed", observedByRunId: null },
          updatedAt: now,
        },
      });
    }
  }

  for (const session of projection.providerSessions) {
    // An errored session can still own a reusable live runtime.
    if (session.status === "stopped") continue;
    yield* emitEvent({
      type: "provider-session.detached",
      threadId: command.threadId,
      driver: session.driver,
      providerInstanceId: session.providerInstanceId,
      occurredAt: now,
      payload: {
        providerSessionId: session.id,
        detachedAt: now,
        reason: "Thread deleted.",
      },
    });
    effects.push({
      id: `effect:${command.commandId}:provider-session.detach:${session.id}`,
      commandId: command.commandId,
      threadId: command.threadId,
      request: {
        type: "provider-session.detach",
        providerSessionId: session.id,
        detail: "Thread deleted.",
        revokeMcpCredential: true,
      },
    });
  }
  effects.push({
    id: `effect:${command.commandId}:scheduled-tasks.cleanup`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "scheduled-tasks.cleanup" },
  });
  effects.push({
    id: `effect:${command.commandId}:terminal.cleanup`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "terminal.cleanup", deletedThread: true },
  });
  effects.push({
    id: `effect:${command.commandId}:preview.cleanup`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "preview.cleanup" },
  });
  const attachmentIds = Array.from(new Set(input.attachmentIds));
  if (attachmentIds.length > 0) {
    effects.push({
      id: `effect:${command.commandId}:attachment.cleanup`,
      commandId: command.commandId,
      threadId: command.threadId,
      request: { type: "attachment.cleanup", attachmentIds },
    });
  }
  return { events, effects };
});

const historyKey = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export const isForkHistoryReplacement = (event: OrchestrationV2DomainEvent) =>
  event.type === "thread.metadata-updated" &&
  event.payload.forkHistoryAttachmentIds !== undefined &&
  event.id.endsWith(',"history"]');

export const liveForkChildren = (sql: SqlClient.SqlClient, parent: ThreadId) =>
  sql<{ thread_id: ThreadId }>`
      WITH RECURSIVE dependents(thread_id, deleted_at) AS (
        SELECT thread_id, deleted_at FROM orchestration_v2_projection_threads
        WHERE (json_extract(payload_json, '$.forkedFrom.type') = 'run'
          AND json_extract(payload_json, '$.forkedFrom.threadId') = ${parent})
           OR ((json_extract(payload_json, '$.lineage.sideChat') = 1
                OR json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent')
               AND json_extract(payload_json, '$.lineage.parentThreadId') = ${parent})
        UNION
        SELECT child.thread_id, child.deleted_at FROM dependents
        JOIN orchestration_v2_projection_threads AS child
          ON json_extract(child.payload_json, '$.forkedFrom.threadId') = dependents.thread_id
        WHERE dependents.deleted_at IS NOT NULL AND json_extract(child.payload_json, '$.forkedFrom.type') = 'run'
      ) SELECT thread_id FROM dependents WHERE deleted_at IS NULL`;

export const liveLineageDescendants = (sql: SqlClient.SqlClient, root: ThreadId) =>
  sql<{ thread_id: ThreadId }>`
    WITH RECURSIVE descendants(thread_id) AS (
      SELECT ${root}
      UNION
      SELECT child.thread_id FROM descendants
      JOIN orchestration_v2_projection_threads AS child
        ON json_extract(child.payload_json, '$.lineage.parentThreadId') = descendants.thread_id
      WHERE child.deleted_at IS NULL
    )
    SELECT thread_id FROM descendants WHERE thread_id <> ${root}`;

export const preserveForkHistory = Effect.fn("ThreadDeletion.preserveForkHistory")(function* (
  sql: SqlClient.SqlClient,
  store: ProjectionStoreV2Shape,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const deleted = new Set(
    events.filter((event) => event.type === "thread.deleted").map((event) => event.threadId),
  );
  const copies: OrchestrationV2DomainEvent[] = [];
  for (const deletion of events) {
    if (deletion.type !== "thread.deleted") continue;
    const children = yield* liveForkChildren(sql, deletion.threadId);
    for (const { thread_id: threadId } of children) {
      if (deleted.has(threadId)) continue;
      const projection = yield* store.getThreadProjection(threadId);
      const fork = projection.thread.forkedFrom;
      if (
        projection.thread.lineage.sideChat === true ||
        projection.thread.lineage.relationshipToParent === "subagent"
      ) {
        for (const request of projection.runtimeRequests) {
          if (
            request.status !== "pending" ||
            request.parentReview?.status !== "reviewing" ||
            request.parentReview.parentThreadId !== deletion.threadId
          )
            continue;
          copies.push({
            id: EventId.make(historyKey([deletion.id, threadId, "escalate", request.id])),
            type: "runtime-request.updated",
            threadId,
            nodeId: request.nodeId,
            occurredAt: deletion.occurredAt,
            payload: {
              ...request,
              parentReview: {
                status: "escalated",
                parentThreadId: deletion.threadId,
                escalatedReason: "Parent thread was deleted.",
                updatedAt: deletion.occurredAt,
              },
            },
          });
        }
        // The child already owns its transcript and any portable handoff.
        copies.push({
          threadId,
          occurredAt: deletion.occurredAt,
          id: EventId.make(historyKey([deletion.id, threadId, "detach"])),
          type: "thread.metadata-updated",
          payload: {
            ...projection.thread,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            updatedAt: deletion.occurredAt,
          },
        });
        for (const { thread_id: descendantId } of yield* liveLineageDescendants(sql, threadId)) {
          if (deleted.has(descendantId)) continue;
          const descendant = yield* store.getThread(descendantId);
          if (descendant.lineage.rootThreadId !== projection.thread.lineage.rootThreadId) continue;
          copies.push({
            threadId: descendantId,
            occurredAt: deletion.occurredAt,
            id: EventId.make(historyKey([deletion.id, descendantId, "reroot"])),
            type: "thread.metadata-updated",
            payload: {
              ...descendant,
              lineage: { ...descendant.lineage, rootThreadId: threadId },
              updatedAt: deletion.occurredAt,
            },
          });
        }
        continue;
      }
      if (fork?.type !== "run") continue;
      const prefix = projection.visibleTurnItems.filter((row) => row.visibility !== "local");
      const stamp = { threadId, occurredAt: deletion.occurredAt };
      const files = yield* store.getThreadAttachmentIds(fork.threadId, {
        throughRunId: fork.runId,
      });
      // Live subscribers replace their snapshot before seeing any of the copied rows.
      copies.push({
        ...stamp,
        id: EventId.make(historyKey([deletion.id, threadId, "history"])),
        type: "thread.metadata-updated",
        payload: {
          ...projection.thread,
          forkedFrom: null,
          lineage:
            projection.thread.lineage.parentThreadId !== null &&
            deleted.has(projection.thread.lineage.parentThreadId)
              ? { ...projection.thread.lineage, parentThreadId: null, relationshipToParent: null }
              : projection.thread.lineage,
          historyOrigin: "v1_import",
          forkHistoryAttachmentIds: files,
          updatedAt: deletion.occurredAt,
        },
      });
      const itemIds = new Map(
        prefix.map(
          ({ item }, index) =>
            [item.id, TurnItemId.make(`fork-history:${threadId}:${index}`)] as const,
        ),
      );
      const messageGroups = new Map<ThreadId, MessageId[]>();
      for (const { item } of prefix) {
        if (item.type !== "user_message" && item.type !== "assistant_message") continue;
        const group = messageGroups.get(item.threadId) ?? [];
        group.push(item.messageId);
        messageGroups.set(item.threadId, group);
      }
      const messageId = (id: MessageId) => MessageId.make(historyKey([threadId, "history", id]));
      for (const [source, ids] of messageGroups) {
        for (const [id, message] of yield* store.getMessagesById(source, ids)) {
          copies.push({
            ...stamp,
            id: EventId.make(historyKey([deletion.id, threadId, "message", id])),
            type: "message.updated",
            payload: { ...message, id: messageId(id), threadId, nodeId: null, runId: null },
          });
        }
      }
      for (const { item } of prefix) {
        const id = itemIds.get(item.id)!;
        copies.push({
          ...stamp,
          id: EventId.make(historyKey([deletion.id, threadId, "item", id])),
          type: "turn-item.updated",
          payload: {
            ...item,
            id,
            threadId,
            runId: null,
            nodeId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId:
              item.parentItemId === null ? null : (itemIds.get(item.parentItemId) ?? null),
            ...(item.type === "user_message" || item.type === "assistant_message"
              ? { messageId: messageId(item.messageId) }
              : {}),
          },
        });
      }
      const localRunless = projection.turnItems.filter(
        (item) => item.runId === null && item.ordinal < 1_000_000,
      );
      if (localRunless.length > 0) {
        yield* sql`DELETE FROM orchestration_v2_turn_item_positions WHERE thread_id = ${threadId}
          AND ordinal < 1000000 AND turn_item_id IN (SELECT turn_item_id FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND run_id IS NULL)`;
        for (const item of localRunless) {
          copies.push({
            ...stamp,
            id: EventId.make(historyKey([deletion.id, threadId, "reorder", item.id])),
            type: "turn-item.updated",
            payload: item,
          });
        }
      }
    }
  }
  return copies.length === 0 ? events : [...copies, ...events];
});

export const purgeThreadRecords = Effect.fn("ThreadDeletion.purgeThreadRecords")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  sequence: number,
  occurredAt: DateTime.Utc,
  commandId?: CommandId,
) {
  yield* sql`INSERT OR IGNORE INTO orchestration_v2_deleted_thread_ids VALUES (${threadId})`;
  // Keep only resource ownership. The transcript and its projections are erased in this transaction.
  yield* sql`INSERT OR IGNORE INTO orchestration_v2_worktree_cleanup
    SELECT t.thread_id, p.workspace_root, json_object(
      'id', t.thread_id, 'projectId', t.project_id, 'title', t.thread_id,
      'worktreePath', json_extract(t.payload_json, '$.worktreePath'),
      'branch', json_extract(t.payload_json, '$.branch'),
      'lineage', json_extract(t.payload_json, '$.lineage'), 'archivedAt', NULL)
    FROM orchestration_v2_projection_threads t JOIN projection_projects p USING (project_id)
    WHERE t.thread_id = ${threadId} AND json_extract(t.payload_json, '$.worktreePath') IS NOT NULL
      AND json_extract(t.payload_json, '$.branch') IS NOT NULL`;
  yield* sql`INSERT OR IGNORE INTO orchestration_v2_checkpoint_cleanup
    SELECT t.thread_id, p.workspace_root, json_extract(t.payload_json, '$.worktreePath'),
      (SELECT json_group_array(json_object('id', s.scope_id, 'cwd', json_extract(s.payload_json, '$.cwd')))
       FROM orchestration_v2_projection_checkpoint_scopes s WHERE s.thread_id = t.thread_id)
    FROM orchestration_v2_projection_threads t LEFT JOIN projection_projects p USING (project_id)
    WHERE t.thread_id = ${threadId}
      AND (p.workspace_root IS NOT NULL OR json_extract(t.payload_json, '$.worktreePath') IS NOT NULL
        OR EXISTS (SELECT 1 FROM orchestration_v2_projection_checkpoint_scopes s WHERE s.thread_id = t.thread_id))`;
  yield* sql`INSERT INTO orchestration_v2_projection_metadata
    (projection_name, schema_version, last_sequence, updated_at)
    VALUES (${EVENT_LOG_DELETED_THROUGH}, 2, ${sequence}, ${DateTime.formatIso(occurredAt)})
    ON CONFLICT(projection_name) DO UPDATE SET
      last_sequence = MAX(last_sequence, excluded.last_sequence), updated_at = excluded.updated_at`;
  yield* sql`DELETE FROM orchestration_v2_projection_context_transfers
    WHERE source_thread_id = ${threadId} OR target_thread_id = ${threadId}`;
  const excludeCurrentReceipt =
    commandId === undefined ? sql`` : sql` AND command_id <> ${commandId}`;
  yield* sql`DELETE FROM orchestration_command_receipts
    WHERE aggregate_kind = 'thread' AND aggregate_id = ${threadId}${excludeCurrentReceipt}`;
  yield* sql`DELETE FROM orchestration_v2_command_receipts
    WHERE thread_id = ${threadId}${excludeCurrentReceipt}`;
  for (const table of [
    "mcp_app_model_context",
    "provider_session_runtime",
    "orchestration_v2_legacy_imports",
    "projection_thread_messages",
    "projection_thread_sessions",
    "projection_thread_pull_requests",
    "projection_threads",
    "orchestration_v2_events",
    "orchestration_v2_thread_launch_workflows",
    "orchestration_v2_projection_context_handoffs",
    "orchestration_v2_projection_checkpoints",
    "orchestration_v2_projection_checkpoint_scopes",
    "orchestration_v2_projection_turn_items",
    "orchestration_v2_projection_plans",
    "orchestration_v2_projection_messages",
    "orchestration_v2_projection_runtime_requests",
    "orchestration_v2_projection_provider_turns",
    "orchestration_v2_projection_provider_threads",
    "orchestration_v2_projection_provider_session_bindings",
    "orchestration_v2_projection_provider_sessions",
    "orchestration_v2_projection_subagents",
    "orchestration_v2_projection_nodes",
    "orchestration_v2_projection_run_attempts",
    "orchestration_v2_projection_runs",
    "orchestration_v2_turn_item_positions",
    "orchestration_v2_projection_threads",
  ]) {
    yield* sql`DELETE FROM ${sql(table)} WHERE thread_id = ${threadId}`;
  }
  yield* sql`DELETE FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}`;
});
