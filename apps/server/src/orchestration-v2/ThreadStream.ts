import type {
  MessageId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
  PlanId,
  TurnItemId,
} from "@coop-code/contracts";
import type * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as UsageService from "../usage/UsageService.ts";
import { priceProviderTurnUsage } from "../usage/usagePricing.ts";

import { omitLocalVisibleTurnItems } from "@coop-code/shared/orchestrationV2BoundedSnapshot";
import { dedupeSnapshotBodies } from "@coop-code/shared/orchestrationV2DedupedBodies";

import {
  buildBoundedThreadProjection,
  type BoundedProjectionResult,
} from "./threadHistoryPaging.ts";
import {
  capProjectionCheckpointFilesForWire,
  projectContextHandoffForWire,
  projectTurnItemForWire,
} from "./WireProjection.ts";

export const makeThreadEventPricer = Effect.fn("ThreadStream.makeThreadEventPricer")(function* () {
  const usage = yield* Effect.serviceOption(UsageService.UsageService);
  const priceSettled = Effect.fn("ThreadStream.priceSettled")(function* (
    item: ThreadEventStreamItem,
    event: Extract<ThreadEventStreamItem["event"], { type: "provider-turn.updated" }>,
  ) {
    if (Option.isNone(usage)) return item;
    const rates = yield* usage.value.threadRates;
    if (!rates) return item;
    const turn = event.payload;
    const usageEstimate = priceProviderTurnUsage(turn, rates);
    return usageEstimate
      ? { ...item, event: { ...event, payload: { ...turn, usageEstimate } } }
      : item;
  });
  return (item: ThreadEventStreamItem): Effect.Effect<ThreadEventStreamItem> => {
    const { event } = item;
    return event.type === "provider-turn.updated" &&
      event.payload.status !== "pending" &&
      event.payload.status !== "running"
      ? priceSettled(item, event)
      : Effect.succeed(item);
  };
});

export const THREAD_RESUME_MAX_REPLAY_EVENTS = 128;

export const THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES = 1_048_576;

/** Decoded objects and temporary strings exceed stored JSON size, even before wire slimming. */
export const THREAD_RESUME_MAX_RAW_PAYLOAD_BYTES = 1_048_576;

export function isThreadReplayRawPayloadSafe(rawPayloadBytes: number): boolean {
  return rawPayloadBytes <= THREAD_RESUME_MAX_RAW_PAYLOAD_BYTES;
}

export function threadReplayEncodedBytes(
  items: ReadonlyArray<unknown>,
  limit: number = THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES,
): number {
  let total = 0;
  for (const item of items) {
    const encoded = JSON.stringify(item);
    total += Buffer.byteLength(encoded ?? "", "utf8");
    if (total > limit) break;
  }
  return total;
}

type ThreadSnapshotStreamItem = Extract<
  OrchestrationV2ThreadStreamItem,
  { readonly kind: "snapshot" }
>;

export function boundedSnapshotResponseFields(input: {
  readonly bounded: BoundedProjectionResult;
  readonly compactTurnItems: boolean;
  readonly dedupeBodies: boolean;
  readonly compactIds: boolean;
}) {
  const { bounded } = input;
  const capped = capProjectionCheckpointFilesForWire(bounded.projection);
  // Dedupe keeps shared items one object, which the compaction's identity check needs.
  const projection = input.dedupeBodies ? dedupeSnapshotBodies(capped) : capped;
  const compactProjection = input.compactTurnItems ? omitLocalVisibleTurnItems(projection) : null;
  return {
    projection: compactProjection ?? projection,
    historyCursor: bounded.historyCursor,
    hasMoreHistory: bounded.hasMoreHistory,
    latestLocalTurnOrdinal: bounded.latestLocalTurnOrdinal,
    ...(compactProjection === null ? {} : { turnItemsOmitLocalVisible: true as const }),
    ...(input.compactIds ? { idTable: true as const } : {}),
  };
}

export function buildBoundedThreadStreamSnapshot(input: {
  readonly snapshotSequence: number;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly compactTurnItems?: boolean;
  readonly dedupeBodies?: boolean;
  readonly compactIds?: boolean;
}): ThreadSnapshotStreamItem {
  const projectedById = new Map<string, OrchestrationV2ThreadProjection["turnItems"][number]>();
  const projectItem = (item: OrchestrationV2ThreadProjection["turnItems"][number]) => {
    const key = `${item.threadId}:${item.id}`;
    const existing = projectedById.get(key);
    if (existing !== undefined) return existing;
    const projected = projectTurnItemForWire(item);
    projectedById.set(key, projected);
    return projected;
  };
  const bounded = buildBoundedThreadProjection({
    snapshotSequence: input.snapshotSequence,
    projection: {
      ...input.projection,
      contextHandoffs: input.projection.contextHandoffs.map(projectContextHandoffForWire),
    },
    projectItem,
  });
  return {
    kind: "snapshot",
    snapshotSequence: input.snapshotSequence,
    ...boundedSnapshotResponseFields({
      bounded,
      compactTurnItems: input.compactTurnItems === true,
      dedupeBodies: input.dedupeBodies === true,
      compactIds: input.compactIds === true,
    }),
  };
}

export type ThreadResumePlan =
  | {
      readonly mode: "replay";
      readonly afterSequence: number;
      readonly throughSequence: number;
    }
  | { readonly mode: "snapshot" };

/** Bound event count and encoded bytes; replace excessive replay with one current snapshot. */
export function decideThreadResume(input: {
  readonly afterSequence: number;
  readonly highWater: number;
  readonly replayEventCount: number;
  readonly replayEncodedBytes: number;
}): ThreadResumePlan {
  if (
    input.afterSequence > input.highWater ||
    input.replayEventCount > THREAD_RESUME_MAX_REPLAY_EVENTS ||
    input.replayEncodedBytes > THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES
  ) {
    return { mode: "snapshot" };
  }
  return {
    mode: "replay",
    afterSequence: input.afterSequence,
    throughSequence: input.highWater,
  };
}

export type ThreadStreamTextDelta =
  | {
      readonly kind: "text-delta";
      readonly sequence: number;
      readonly target: "message";
      readonly id: MessageId;
      readonly mirrorItemId?: TurnItemId;
      readonly offset: number;
      readonly chunk: string;
      readonly occurredAt: DateTime.Utc;
      readonly updatedAt?: DateTime.Utc;
      readonly mirrorUpdatedAt?: DateTime.Utc;
      readonly done?: true;
    }
  | {
      readonly kind: "text-delta";
      readonly sequence: number;
      readonly target: "turn-item";
      readonly id: TurnItemId;
      readonly offset: number;
      readonly chunk: string;
      readonly occurredAt: DateTime.Utc;
      readonly updatedAt?: DateTime.Utc;
      readonly done?: true;
    }
  | {
      readonly kind: "text-delta";
      readonly sequence: number;
      readonly target: "plan";
      readonly id: PlanId;
      readonly mirrorItemId?: TurnItemId;
      readonly offset: number;
      readonly chunk: string;
      readonly occurredAt: DateTime.Utc;
      readonly mirrorUpdatedAt?: DateTime.Utc;
    };

export type ThreadStreamLiveItem = OrchestrationV2ThreadStreamItem | ThreadStreamTextDelta;

const LIVE_TEXT_DELTA_MEMORY = 32;

function sameStructuralValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  if (DateTime.isDateTime(left)) {
    if (!DateTime.isDateTime(right)) return false;
    if (DateTime.toEpochMillis(left) !== DateTime.toEpochMillis(right)) return false;
    return (
      DateTime.isUtc(left) === DateTime.isUtc(right) &&
      (DateTime.isUtc(left) || String(left) === String(right))
    );
  }
  if (DateTime.isDateTime(right)) return false;
  if (left instanceof Date || right instanceof Date) {
    return (
      left instanceof Date && right instanceof Date && Object.is(left.getTime(), right.getTime())
    );
  }
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!sameStructuralValue(left[i], right[i])) return false;
    }
    return true;
  }
  if (Array.isArray(right)) return false;
  return sameRecord(left as Record<string, unknown>, right as Record<string, unknown>);
}

function sameRecord(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  let leftDefinedCount = 0;
  for (const key in left) {
    if (!Object.prototype.hasOwnProperty.call(left, key)) continue;
    const leftValue = left[key];
    if (leftValue === undefined) continue;
    leftDefinedCount += 1;
    if (!sameStructuralValue(leftValue, right[key])) return false;
  }
  let rightDefinedCount = 0;
  for (const key in right) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) continue;
    if (right[key] !== undefined) rightDefinedCount += 1;
  }
  return leftDefinedCount === rightDefinedCount;
}

function sameRecordSkipping(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
  isSkippedKey: (key: string) => boolean,
): boolean {
  let leftCount = 0;
  for (const key in left) {
    if (!Object.prototype.hasOwnProperty.call(left, key)) continue;
    leftCount += 1;
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
    if (isSkippedKey(key)) continue;
    if (!sameStructuralValue(left[key], right[key])) return false;
  }
  let rightCount = 0;
  for (const key in right) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) continue;
    rightCount += 1;
  }
  return leftCount === rightCount;
}

const isSkippedMessageKey = (key: string) =>
  key === "text" || key === "updatedAt" || key === "streaming";
const isSkippedTextTurnItemKey = (key: string) =>
  key === "text" ||
  key === "updatedAt" ||
  key === "streaming" ||
  key === "status" ||
  key === "completedAt";
const isSkippedPlanTurnItemKey = (key: string) =>
  key === "markdown" ||
  key === "updatedAt" ||
  key === "streaming" ||
  key === "status" ||
  key === "completedAt";
const isSkippedPlanKey = (key: string) => key === "markdown";

type StreamableTextTurnItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" | "reasoning" | "proposed_plan" }
>;
type StreamableProposedPlan = Extract<
  OrchestrationV2PlanArtifact,
  { readonly kind: "proposed_plan" }
>;
type ThreadEventStreamItem = Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }>;

function rememberBounded<K, V>(memory: Map<K, V>, key: K, value: V): void {
  memory.delete(key);
  memory.set(key, value);
  if (memory.size > LIVE_TEXT_DELTA_MEMORY) {
    memory.delete(memory.keys().next().value as K);
  }
}

function sameInstant(left: DateTime.Utc, right: DateTime.Utc): boolean {
  return DateTime.toEpochMillis(left) === DateTime.toEpochMillis(right);
}

function sameNullableInstant(left: DateTime.Utc | null, right: DateTime.Utc | null): boolean {
  return left === right || (left !== null && right !== null && sameInstant(left, right));
}

function isStreamableTextTurnItem(item: OrchestrationV2TurnItem): item is StreamableTextTurnItem {
  return (
    item.type === "assistant_message" || item.type === "reasoning" || item.type === "proposed_plan"
  );
}

function isStreamableProposedPlan(
  plan: OrchestrationV2PlanArtifact,
): plan is StreamableProposedPlan {
  return plan.kind === "proposed_plan" && (plan.status === "draft" || plan.status === "active");
}

function turnItemText(item: StreamableTextTurnItem): string {
  return item.type === "proposed_plan" ? item.markdown : item.text;
}

function sameTurnItemExceptStreamingFields(
  previous: StreamableTextTurnItem,
  next: StreamableTextTurnItem,
): boolean {
  if (previous.type !== next.type) {
    return false;
  }
  return sameRecordSkipping(
    previous as unknown as Record<string, unknown>,
    next as unknown as Record<string, unknown>,
    previous.type === "proposed_plan" ? isSkippedPlanTurnItemKey : isSkippedTextTurnItemKey,
  );
}

function matchMessageDelta(
  previous: OrchestrationV2ConversationMessage | undefined,
  item: ThreadEventStreamItem & {
    readonly event: Extract<ThreadEventStreamItem["event"], { readonly type: "message.updated" }>;
  },
) {
  const next = item.event.payload;
  if (
    previous === undefined ||
    !previous.streaming ||
    previous.id !== next.id ||
    previous.role !== next.role ||
    next.text.length < previous.text.length ||
    !next.text.startsWith(previous.text) ||
    !sameRecordSkipping(
      previous as unknown as Record<string, unknown>,
      next as unknown as Record<string, unknown>,
      isSkippedMessageKey,
    )
  ) {
    return null;
  }
  return {
    offset: previous.text.length,
    chunk: next.text.slice(previous.text.length),
    done: !next.streaming,
    occurredAt: item.event.occurredAt,
    updatedAt: next.updatedAt,
    next,
  } as const;
}

function matchTurnItemDelta(
  previous: StreamableTextTurnItem | undefined,
  item: ThreadEventStreamItem & {
    readonly event: Extract<ThreadEventStreamItem["event"], { readonly type: "turn-item.updated" }>;
  },
) {
  const next = item.event.payload;
  if (
    previous === undefined ||
    !isStreamableTextTurnItem(next) ||
    previous.type !== next.type ||
    !previous.streaming ||
    previous.status !== "running" ||
    (next.type === "assistant_message" && next.textOmitted === true)
  ) {
    return null;
  }
  let done = false;
  if (next.streaming) {
    if (next.status !== "running" || !sameNullableInstant(next.completedAt, previous.completedAt)) {
      return null;
    }
  } else {
    if (
      next.status !== "completed" ||
      next.completedAt === null ||
      !sameInstant(next.completedAt, next.updatedAt)
    ) {
      return null;
    }
    done = true;
  }
  const previousText = turnItemText(previous);
  const nextText = turnItemText(next);
  if (
    nextText.length < previousText.length ||
    !nextText.startsWith(previousText) ||
    !sameTurnItemExceptStreamingFields(previous, next)
  ) {
    return null;
  }
  return {
    offset: previousText.length,
    chunk: nextText.slice(previousText.length),
    done,
    occurredAt: item.event.occurredAt,
    updatedAt: next.updatedAt,
    next,
  } as const;
}

function matchPlanDelta(
  previous: StreamableProposedPlan | undefined,
  item: ThreadEventStreamItem & {
    readonly event: Extract<ThreadEventStreamItem["event"], { readonly type: "plan.updated" }>;
  },
) {
  const next = item.event.payload;
  if (
    previous === undefined ||
    !isStreamableProposedPlan(next) ||
    previous.status !== next.status ||
    next.markdown.length < previous.markdown.length ||
    !next.markdown.startsWith(previous.markdown) ||
    !sameRecordSkipping(
      previous as unknown as Record<string, unknown>,
      next as unknown as Record<string, unknown>,
      isSkippedPlanKey,
    )
  ) {
    return null;
  }
  return {
    offset: previous.markdown.length,
    chunk: next.markdown.slice(previous.markdown.length),
    occurredAt: item.event.occurredAt,
    next,
  } as const;
}

export function makeLiveTextDeltaBatchEncoder(): (
  items: Arr.NonEmptyReadonlyArray<OrchestrationV2ThreadStreamItem>,
) => Arr.NonEmptyReadonlyArray<ThreadStreamLiveItem> {
  const messages = new Map<MessageId, OrchestrationV2ConversationMessage>();
  const turnItems = new Map<TurnItemId, StreamableTextTurnItem>();
  const plans = new Map<PlanId, StreamableProposedPlan>();

  const clear = () => {
    messages.clear();
    turnItems.clear();
    plans.clear();
  };

  const recordMessage = (message: OrchestrationV2ConversationMessage) => {
    if (message.streaming) rememberBounded(messages, message.id, message);
    else messages.delete(message.id);
  };

  const recordTurnItem = (turnItem: OrchestrationV2TurnItem) => {
    if (
      isStreamableTextTurnItem(turnItem) &&
      turnItem.streaming &&
      turnItem.status === "running" &&
      !(turnItem.type === "assistant_message" && turnItem.textOmitted === true)
    ) {
      rememberBounded(turnItems, turnItem.id, turnItem);
      return;
    }
    turnItems.delete(turnItem.id);
  };

  const recordPlan = (plan: OrchestrationV2PlanArtifact) => {
    if (isStreamableProposedPlan(plan)) rememberBounded(plans, plan.id, plan);
    else plans.delete(plan.id);
  };

  const seedFromSnapshot = (snapshot: ThreadSnapshotStreamItem) => {
    clear();
    const messageTextById = new Map(
      snapshot.projection.messages.map((message) => [message.id, message.text] as const),
    );
    for (const message of snapshot.projection.messages) {
      if (message.streaming) rememberBounded(messages, message.id, message);
    }
    for (const plan of snapshot.projection.plans) {
      if (isStreamableProposedPlan(plan)) rememberBounded(plans, plan.id, plan);
    }
    const seedTurnItem = (turnItem: OrchestrationV2TurnItem) => {
      if (
        !isStreamableTextTurnItem(turnItem) ||
        !turnItem.streaming ||
        turnItem.status !== "running"
      ) {
        return;
      }
      if (turnItem.type === "assistant_message" && turnItem.textOmitted === true) {
        const restoredText = messageTextById.get(turnItem.messageId);
        if (restoredText === undefined) return;
        const { textOmitted: _textOmitted, ...rest } = turnItem;
        rememberBounded(turnItems, turnItem.id, { ...rest, text: restoredText });
        return;
      }
      rememberBounded(turnItems, turnItem.id, turnItem);
    };
    for (const turnItem of snapshot.projection.turnItems) seedTurnItem(turnItem);
    if (snapshot.turnItemsOmitLocalVisible === true) {
      for (const row of snapshot.projection.visibleTurnItems) {
        if (row.visibility === "local" || row.sourceThreadId === snapshot.projection.thread.id) {
          seedTurnItem(row.item);
        }
      }
    }
  };

  return (items) => {
    const out: Array<ThreadStreamLiveItem> = [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!;
      if (item.kind === "snapshot") {
        seedFromSnapshot(item);
        out.push(item);
        continue;
      }
      if (item.kind !== "event") {
        out.push(item);
        continue;
      }
      const { event } = item;
      if (event.type === "thread.deleted") {
        clear();
        out.push(item);
        continue;
      }
      if (event.type === "message.updated") {
        const matched = matchMessageDelta(messages.get(event.payload.id), { ...item, event });
        if (matched === null) {
          recordMessage(event.payload);
          out.push(item);
          continue;
        }
        const nextItem = items[index + 1];
        if (
          nextItem !== undefined &&
          nextItem.kind === "event" &&
          nextItem.event.type === "turn-item.updated" &&
          nextItem.event.threadId === event.threadId &&
          nextItem.sequence >= item.sequence &&
          nextItem.event.payload.type === "assistant_message" &&
          nextItem.event.payload.messageId === event.payload.id
        ) {
          const mirror = matchTurnItemDelta(turnItems.get(nextItem.event.payload.id), {
            ...nextItem,
            event: nextItem.event,
          });
          if (
            mirror !== null &&
            mirror.offset === matched.offset &&
            mirror.chunk === matched.chunk &&
            mirror.done === matched.done
          ) {
            recordMessage(matched.next);
            recordTurnItem(mirror.next);
            const occurredAt = mirror.occurredAt;
            const delta: ThreadStreamTextDelta = {
              kind: "text-delta",
              sequence: nextItem.sequence,
              target: "message",
              id: matched.next.id,
              mirrorItemId: mirror.next.id,
              offset: matched.offset,
              chunk: matched.chunk,
              occurredAt,
              ...(sameInstant(matched.updatedAt, occurredAt)
                ? {}
                : { updatedAt: matched.updatedAt }),
              ...(sameInstant(mirror.updatedAt, matched.updatedAt)
                ? {}
                : { mirrorUpdatedAt: mirror.updatedAt }),
              ...(matched.done ? { done: true as const } : {}),
            };
            out.push(delta);
            index += 1;
            continue;
          }
        }
        recordMessage(matched.next);
        const delta: ThreadStreamTextDelta = {
          kind: "text-delta",
          sequence: item.sequence,
          target: "message",
          id: matched.next.id,
          offset: matched.offset,
          chunk: matched.chunk,
          occurredAt: matched.occurredAt,
          ...(sameInstant(matched.updatedAt, matched.occurredAt)
            ? {}
            : { updatedAt: matched.updatedAt }),
          ...(matched.done ? { done: true as const } : {}),
        };
        out.push(delta);
        continue;
      }
      if (event.type === "plan.updated") {
        const matched = matchPlanDelta(plans.get(event.payload.id), { ...item, event });
        if (matched === null) {
          recordPlan(event.payload);
          out.push(item);
          continue;
        }
        const nextItem = items[index + 1];
        if (
          nextItem !== undefined &&
          nextItem.kind === "event" &&
          nextItem.event.type === "turn-item.updated" &&
          nextItem.event.threadId === event.threadId &&
          nextItem.sequence >= item.sequence &&
          nextItem.event.payload.type === "proposed_plan" &&
          nextItem.event.payload.planId === event.payload.id
        ) {
          const mirror = matchTurnItemDelta(turnItems.get(nextItem.event.payload.id), {
            ...nextItem,
            event: nextItem.event,
          });
          if (
            mirror !== null &&
            !mirror.done &&
            mirror.offset === matched.offset &&
            mirror.chunk === matched.chunk
          ) {
            recordPlan(matched.next);
            recordTurnItem(mirror.next);
            const occurredAt = mirror.occurredAt;
            const delta: ThreadStreamTextDelta = {
              kind: "text-delta",
              sequence: nextItem.sequence,
              target: "plan",
              id: matched.next.id,
              mirrorItemId: mirror.next.id,
              offset: matched.offset,
              chunk: matched.chunk,
              occurredAt,
              ...(sameInstant(mirror.updatedAt, occurredAt)
                ? {}
                : { mirrorUpdatedAt: mirror.updatedAt }),
            };
            out.push(delta);
            index += 1;
            continue;
          }
        }
        recordPlan(matched.next);
        const delta: ThreadStreamTextDelta = {
          kind: "text-delta",
          sequence: item.sequence,
          target: "plan",
          id: matched.next.id,
          offset: matched.offset,
          chunk: matched.chunk,
          occurredAt: matched.occurredAt,
        };
        out.push(delta);
        continue;
      }
      if (event.type === "turn-item.updated") {
        const matched = matchTurnItemDelta(turnItems.get(event.payload.id), { ...item, event });
        if (matched === null) {
          recordTurnItem(event.payload);
          out.push(item);
          continue;
        }
        recordTurnItem(matched.next);
        const delta: ThreadStreamTextDelta = {
          kind: "text-delta",
          sequence: item.sequence,
          target: "turn-item",
          id: matched.next.id,
          offset: matched.offset,
          chunk: matched.chunk,
          occurredAt: matched.occurredAt,
          ...(sameInstant(matched.updatedAt, matched.occurredAt)
            ? {}
            : { updatedAt: matched.updatedAt }),
          ...(matched.done ? { done: true as const } : {}),
        };
        out.push(delta);
        continue;
      }
      out.push(item);
    }
    return isNonEmpty(out) ? out : items;
  };
}

function isNonEmpty<A>(items: ReadonlyArray<A>): items is Arr.NonEmptyReadonlyArray<A> {
  return items.length > 0;
}
