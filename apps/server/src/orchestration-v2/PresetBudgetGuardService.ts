import {
  CommandId,
  DEFAULT_AGENT_PRESET_MAX_TOOL_CALLS,
  latestProviderTurnForAttempt,
  MessageId,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  parseMaxContextTokensThreadTag,
  parseMaxToolCallsThreadTag,
  parseMaxTurnsFallbackThreadTag,
  parsePresetThreadTag,
  parseRelayOriginBaseCommitThreadTag,
  THREAD_TAG_RELAY_NEEDED,
  THREAD_TAG_TOOL_BUDGET_WRAP,
  type ThreadId,
} from "@coop-code/contracts";
import * as KeyedLock from "@coop-code/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const PRESET_SOFT_WRAP_UP_STEER_MESSAGE =
  "[BUDGET WRAP-UP] Context budget reached 85%. Stop opening new files or starting new edits immediately. Summarize (1) Completed Results and (2) Remaining Unfinished Checklist, then finish this turn cleanly for relay handoff.";
const PRESET_TOOL_STEP_WRAP_UP_STEER_MESSAGE =
  "[BUDGET WRAP-UP] Tool step budget reached 85%. Stop searching, reading new files, or running extra commands immediately. Summarize (1) Completed Results / Findings and (2) Remaining Unfinished Checklist, then finish this turn cleanly.";

const MAX_TRACKED_RUNS = 2_048;
const MAX_LATEST_HANDOFFS = 256;
const MAX_BUDGET_CACHE_THREADS = 2_048;

const SUBSTANTIVE_TOOL_ITEM_TYPES_LIST = [
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

const SUBSTANTIVE_TOOL_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>(
  SUBSTANTIVE_TOOL_ITEM_TYPES_LIST,
);

function addBoundedSet<T>(set: Set<T>, value: T, limit: number): void {
  if (set.has(value)) set.delete(value);
  set.add(value);
  while (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export interface PresetBudgetGuardServiceShape {
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  readonly getLatestHandoff: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ContextHandoff | undefined>;
}

export class PresetBudgetGuardService extends Context.Service<
  PresetBudgetGuardService,
  PresetBudgetGuardServiceShape
>()("@coop-code/server/orchestration-v2/PresetBudgetGuardService") {}

function isBudgetLifecycleEvent(event: OrchestrationV2DomainEvent): boolean {
  return (
    event.type === "thread.tags-updated" ||
    event.type === "thread.deleted" ||
    event.type === "thread.archived" ||
    event.type === "thread.unarchived"
  );
}

function affectsBudgetEvaluation(event: OrchestrationV2DomainEvent): boolean {
  switch (event.type) {
    case "provider-turn.updated":
    case "provider-thread.updated":
      return true;
    case "turn-item.updated":
      return (
        SUBSTANTIVE_TOOL_ITEM_TYPES.has(event.payload.type) &&
        (event.payload.status === "completed" || event.payload.status === "failed")
      );
    case "node.updated":
      return (
        event.payload.kind === "tool_call" &&
        (event.payload.status === "completed" || event.payload.status === "failed")
      );
    default:
      return false;
  }
}

function countCompletedSubstantiveTools(
  runId: string,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  nodes: ReadonlyArray<{
    readonly id: string;
    readonly runId: string | null;
    readonly kind: string;
    readonly status: string;
  }>,
): number {
  const completedKeys = new Set<string>();
  for (const item of turnItems) {
    if (
      item.runId === runId &&
      SUBSTANTIVE_TOOL_ITEM_TYPES.has(item.type) &&
      (item.status === "completed" || item.status === "failed")
    ) {
      completedKeys.add(item.nodeId ?? item.id);
    }
  }
  for (const node of nodes) {
    if (
      node.runId === runId &&
      node.kind === "tool_call" &&
      (node.status === "completed" || node.status === "failed")
    ) {
      completedKeys.add(node.id);
    }
  }
  return completedKeys.size;
}

const toMillis = (value: unknown): number | undefined => {
  if (DateTime.isDateTime(value)) return DateTime.toEpochMillis(value);
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
};

/**
 * Model rounds, not tool calls: calls that start before any call of the current round
 * finishes were issued in parallel by one model response. Untimed calls count alone.
 */
export function countToolRounds(
  runId: string,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): number {
  const calls = turnItems
    .filter(
      (item) =>
        item.runId === runId &&
        SUBSTANTIVE_TOOL_ITEM_TYPES.has(item.type) &&
        (item.status === "completed" || item.status === "failed"),
    )
    .map((item) => ({
      ordinal: item.ordinal,
      startedAt: toMillis(item.startedAt),
      completedAt: toMillis(item.completedAt),
    }))
    .toSorted(
      (left, right) =>
        (left.startedAt ?? Number.POSITIVE_INFINITY) -
          (right.startedAt ?? Number.POSITIVE_INFINITY) || left.ordinal - right.ordinal,
    );
  let rounds = 0;
  let roundEnd: number | undefined;
  for (const call of calls) {
    if (call.startedAt === undefined || roundEnd === undefined || call.startedAt >= roundEnd) {
      rounds += 1;
      roundEnd = call.startedAt === undefined ? undefined : (call.completedAt ?? call.startedAt);
      continue;
    }
    if (call.completedAt !== undefined) roundEnd = Math.min(roundEnd, call.completedAt);
  }
  return rounds;
}

/** A soft threshold equal to its hard cap would never fire before the interrupt. */
const softThresholdBelow = (hard: number | undefined, soft: number): number | undefined =>
  hard === undefined || soft >= hard ? undefined : soft;

function normalizeSummaryText(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 240);
}

function canonicalizeToolInput(value: unknown, depth = 0): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return normalizeSummaryText(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (depth >= 4) return "[nested]";
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalizeToolInput(entry, depth + 1)).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${key}:${canonicalizeToolInput(entry, depth + 1)}`);
    return `{${entries.join(",")}}`;
  }
  return "";
}

function buildSubstantiveToolSignature(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "command_execution": {
      const summary = normalizeSummaryText(item.input);
      return summary.length > 0 ? `command_execution||${summary}` : null;
    }
    case "dynamic_tool": {
      const toolName = item.toolName?.trim().toLowerCase() ?? "";
      const summary = canonicalizeToolInput(item.input);
      return toolName.length > 0 || summary.length > 0
        ? `dynamic_tool|${toolName}|${summary}`
        : null;
    }
    case "file_change": {
      const files = item.changes?.length
        ? item.changes
            .map((change) => `${change.operation}:${change.path}`)
            .toSorted()
            .join(",")
        : item.fileName;
      const summary = normalizeSummaryText(`${files} ${item.diffStr ?? item.newStr ?? ""}`);
      return summary.length > 0 ? `file_change||${summary}` : null;
    }
    case "file_search": {
      const summary = normalizeSummaryText(item.pattern ?? "");
      return summary.length > 0 ? `file_search||${summary}` : null;
    }
    case "web_search": {
      const summary = normalizeSummaryText((item.patterns ?? []).join("|"));
      return summary.length > 0 ? `web_search||${summary}` : null;
    }
    case "subagent": {
      const toolName = item.providerInstanceId.trim().toLowerCase();
      const summary = normalizeSummaryText(item.prompt);
      return summary.length > 0 ? `subagent|${toolName}|${summary}` : null;
    }
    default:
      return null;
  }
}

export function detectRepeatedToolCallLoop(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  threshold = 3,
): boolean {
  const effectiveThreshold = Math.floor(threshold);
  if (!Number.isFinite(effectiveThreshold) || effectiveThreshold < 2) return false;
  const ordered = items
    .filter(
      (item) =>
        SUBSTANTIVE_TOOL_ITEM_TYPES.has(item.type) &&
        (item.status === "completed" || item.status === "failed"),
    )
    .map((item, index) => ({ item, index }))
    .toSorted((left, right) => {
      const leftOrdinal = typeof left.item.ordinal === "number" ? left.item.ordinal : left.index;
      const rightOrdinal =
        typeof right.item.ordinal === "number" ? right.item.ordinal : right.index;
      return leftOrdinal - rightOrdinal || left.index - right.index;
    })
    .map((entry) => entry.item);
  if (ordered.length < effectiveThreshold) return false;
  const tail = ordered.slice(-effectiveThreshold);
  const firstSignature = buildSubstantiveToolSignature(tail[0]!);
  if (firstSignature === null) return false;
  return tail.every((item) => buildSubstantiveToolSignature(item) === firstSignature);
}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const contextHandoffService = yield* ContextHandoffService.ContextHandoffServiceV2;

  const softContextSteeredRuns = new Set<string>();
  const softToolSteeredRuns = new Set<string>();
  const hardInterruptedRuns = new Set<string>();
  const latestHandoffs = new Map<ThreadId, OrchestrationV2ContextHandoff>();
  const threadBudgetCache = new Map<
    ThreadId,
    {
      readonly maxContextTokens: number | undefined;
      readonly maxTurnsFallback: number | undefined;
      readonly maxToolCalls: number | undefined;
    } | null
  >();

  const tagRelayNeeded = (threadId: ThreadId, runKey: string, stage: "soft" | "hard") =>
    orchestrator.dispatch({
      type: "thread.tag.set",
      commandId: CommandId.make(`preset-budget:relay-tag:${stage}:${runKey}`),
      threadId,
      tag: THREAD_TAG_RELAY_NEEDED,
      tagged: true,
    });

  const tagToolBudgetWrap = (threadId: ThreadId, runKey: string) =>
    orchestrator.dispatch({
      type: "thread.tag.set",
      commandId: CommandId.make(`preset-budget:tool-wrap-tag:${runKey}`),
      threadId,
      tag: THREAD_TAG_TOOL_BUDGET_WRAP,
      tagged: true,
    });

  const handle: PresetBudgetGuardServiceShape["handle"] = Effect.fnUntraced(
    function* (event: OrchestrationV2DomainEvent) {
      if (isBudgetLifecycleEvent(event)) {
        threadBudgetCache.delete(event.threadId);
        if (event.type === "thread.deleted" || event.type === "thread.archived") {
          latestHandoffs.delete(event.threadId);
        }
        return;
      }
      if (!affectsBudgetEvaluation(event)) return;

      let budget = threadBudgetCache.get(event.threadId);
      if (budget === undefined) {
        const thread = yield* projections.getThread(event.threadId);
        if (
          thread.lineage.parentThreadId === null ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null
        ) {
          setBoundedMap(threadBudgetCache, event.threadId, null, MAX_BUDGET_CACHE_THREADS);
          return;
        }
        const maxContextTokens = parseMaxContextTokensThreadTag(thread.tags);
        const maxTurnsFallback = parseMaxTurnsFallbackThreadTag(thread.tags);
        const explicitMaxToolCalls = parseMaxToolCallsThreadTag(thread.tags);
        const isPresetChild =
          parsePresetThreadTag(thread.tags) !== undefined ||
          maxContextTokens !== undefined ||
          maxTurnsFallback !== undefined ||
          explicitMaxToolCalls !== undefined;
        const maxToolCalls = isPresetChild
          ? (explicitMaxToolCalls ?? DEFAULT_AGENT_PRESET_MAX_TOOL_CALLS)
          : undefined;
        budget =
          maxContextTokens === undefined &&
          maxTurnsFallback === undefined &&
          maxToolCalls === undefined
            ? null
            : { maxContextTokens, maxTurnsFallback, maxToolCalls };
        setBoundedMap(threadBudgetCache, event.threadId, budget, MAX_BUDGET_CACHE_THREADS);
      }
      if (budget === null) return;
      const { maxContextTokens, maxTurnsFallback, maxToolCalls } = budget;

      const runRecords = yield* projections.getThreadRecords(event.threadId, ["runs"], {
        runStatuses: ["running", "waiting"],
      });
      const activeRun = runRecords.runs.find(
        (run) => run.status === "running" || run.status === "waiting",
      );
      if (activeRun === undefined) return;
      const runKey = `${event.threadId}:${activeRun.id}`;
      if (hardInterruptedRuns.has(runKey)) return;

      const projection = yield* projections.getThreadRecords(
        event.threadId,
        ["providerThreads", "providerTurns", "turnItems", "nodes"],
        {
          turnItemRunIds: [activeRun.id],
          turnItemTypes: SUBSTANTIVE_TOOL_ITEM_TYPES_LIST,
          ...(activeRun.providerThreadId === null
            ? {}
            : {
                providerThreadIds: [activeRun.providerThreadId],
                providerTurnThreadIds: [activeRun.providerThreadId],
              }),
        },
      );
      const { thread } = projection;
      if (
        thread.lineage.parentThreadId === null ||
        thread.archivedAt !== null ||
        thread.deletedAt !== null
      ) {
        setBoundedMap(threadBudgetCache, event.threadId, null, MAX_BUDGET_CACHE_THREADS);
        return;
      }

      const completedToolCount = countCompletedSubstantiveTools(
        activeRun.id,
        projection.turnItems,
        projection.nodes,
      );
      // Never trigger before at least 1 substantive tool call finishes (guards initial cache_read).
      if (completedToolCount < 1) return;

      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === activeRun.providerThreadId,
      );
      // Only the active attempt's own report counts: the provider thread's usage and older
      // turns carry the previous run's context and would trip a run that just started.
      const activeProviderTurn = latestProviderTurnForAttempt(
        projection.providerTurns,
        activeRun.activeAttemptId,
      );
      const usedTokens = activeProviderTurn?.tokenUsage?.usedTokens;

      const activeRunTurnItems = projection.turnItems.filter((item) => item.runId === activeRun.id);
      const repeatedLoop = detectRepeatedToolCallLoop(activeRunTurnItems, 3);
      const softToolThreshold =
        maxToolCalls !== undefined
          ? softThresholdBelow(maxToolCalls, Math.max(1, Math.ceil(0.85 * maxToolCalls)))
          : undefined;
      const hitToolStepHardCap =
        (maxToolCalls !== undefined && completedToolCount >= maxToolCalls) || repeatedLoop;

      const toolRounds =
        activeRunTurnItems.length > 0
          ? countToolRounds(activeRun.id, activeRunTurnItems)
          : completedToolCount;
      const useTurnsFallback = maxContextTokens === undefined || usedTokens === undefined;
      const hitContextHardCap =
        (maxContextTokens !== undefined &&
          usedTokens !== undefined &&
          usedTokens >= maxContextTokens) ||
        (useTurnsFallback && maxTurnsFallback !== undefined && toolRounds >= maxTurnsFallback);
      const hitHardCap = hitContextHardCap || hitToolStepHardCap;

      if (hitHardCap) {
        addBoundedSet(hardInterruptedRuns, runKey, MAX_TRACKED_RUNS);
        const interruptReason = repeatedLoop
          ? "Repeated identical tool call loop detected."
          : hitToolStepHardCap
            ? "Tool step budget hard limit reached."
            : "Context budget hard limit reached.";
        yield* orchestrator
          .dispatch({
            type: "run.interrupt",
            commandId: CommandId.make(`preset-budget:interrupt:${runKey}`),
            threadId: thread.id,
            runId: activeRun.id,
            reason: interruptReason,
          })
          .pipe(Effect.ignoreCause({ log: true }));
        if (providerThread !== undefined) {
          const handoffRecords = yield* projections
            .getThreadRecords(thread.id, ["runs", "turnItems"])
            .pipe(Effect.catchCause(() => Effect.undefined));
          const createdAt = yield* DateTime.now;
          const relayOriginBaseCommit = parseRelayOriginBaseCommitThreadTag(thread.tags);
          const handoff = yield* contextHandoffService
            .prepareProviderHandoff({
              threadId: thread.id,
              targetRunId: activeRun.id,
              transferId: null,
              fromProviderThreadIds: [providerThread.id],
              toProviderThreadId: providerThread.id,
              fromProviderInstanceId: activeRun.providerInstanceId,
              toProviderInstanceId: activeRun.providerInstanceId,
              coveredRunOrdinals: { from: 1, to: activeRun.ordinal },
              strategy: "full_thread_summary",
              runs: handoffRecords?.runs ?? runRecords.runs,
              items: handoffRecords?.turnItems ?? projection.turnItems,
              createdAt,
              ...(relayOriginBaseCommit === undefined ? {} : { relayOriginBaseCommit }),
            })
            .pipe(Effect.catchCause(() => Effect.undefined));
          if (handoff !== undefined) {
            setBoundedMap(latestHandoffs, thread.id, handoff, MAX_LATEST_HANDOFFS);
          }
        }
        yield* tagRelayNeeded(thread.id, runKey, "hard");
        return;
      }

      const softTurnsThreshold =
        maxTurnsFallback === undefined
          ? undefined
          : softThresholdBelow(maxTurnsFallback, Math.max(1, maxTurnsFallback - 2));
      const hitContextSoftCap =
        (maxContextTokens !== undefined &&
          usedTokens !== undefined &&
          usedTokens >= 0.85 * maxContextTokens) ||
        (useTurnsFallback && softTurnsThreshold !== undefined && toolRounds >= softTurnsThreshold);
      const hitToolStepSoftCap =
        softToolThreshold !== undefined && completedToolCount >= softToolThreshold;

      // Context and tool-step wrap-ups dedupe separately so one never swallows the other.
      // Untraced like `handle`, which runs per domain event.
      const steer = Effect.fnUntraced(function* (kind: "context" | "tool") {
        if (kind === "tool") yield* tagToolBudgetWrap(thread.id, runKey);
        if (!softToolSteeredRuns.has(runKey) && !softContextSteeredRuns.has(runKey)) {
          yield* tagRelayNeeded(thread.id, runKey, "soft");
        }
        addBoundedSet(
          kind === "tool" ? softToolSteeredRuns : softContextSteeredRuns,
          runKey,
          MAX_TRACKED_RUNS,
        );
        const key = kind === "tool" ? `tool:${runKey}` : runKey;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`preset-budget:steer:${key}`),
          messageId: MessageId.make(`message:preset-budget-steer:${key}`),
          threadId: thread.id,
          text:
            kind === "tool"
              ? PRESET_TOOL_STEP_WRAP_UP_STEER_MESSAGE
              : PRESET_SOFT_WRAP_UP_STEER_MESSAGE,
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: activeRun.id },
          createdBy: "agent",
          creationSource: "server",
        });
      });
      if (hitToolStepSoftCap && !softToolSteeredRuns.has(runKey)) {
        yield* steer("tool");
      }
      if (hitContextSoftCap && !softContextSteeredRuns.has(runKey)) {
        yield* steer("context");
      }
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.preset-budget-guard.failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const start: PresetBudgetGuardServiceShape["start"] = Effect.fn("PresetBudgetGuardService.start")(
    function* () {
      const threadLocks = yield* KeyedLock.makeRunner<ThreadId>();
      yield* forkParked(
        Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
          affectsBudgetEvaluation(event) || isBudgetLifecycleEvent(event)
            ? threadLocks.run(event.threadId, handle(event))
            : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.preset-budget-guard.stream-failed", { cause }),
          ),
        ),
      );
    },
  );

  const getLatestHandoff: PresetBudgetGuardServiceShape["getLatestHandoff"] = Effect.fn(
    "PresetBudgetGuardService.getLatestHandoff",
  )((threadId) =>
    Effect.sync(() => {
      const handoff = latestHandoffs.get(threadId);
      if (handoff !== undefined) {
        latestHandoffs.delete(threadId);
        latestHandoffs.set(threadId, handoff);
      }
      return handoff;
    }),
  );

  return PresetBudgetGuardService.of({
    start,
    handle,
    getLatestHandoff,
  });
});

export const layer: Layer.Layer<
  PresetBudgetGuardService,
  never,
  | Orchestrator.OrchestratorV2
  | ProjectionStore.ProjectionStoreV2
  | ContextHandoffService.ContextHandoffServiceV2
> = Layer.effect(PresetBudgetGuardService, make);
