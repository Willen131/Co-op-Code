import {
  CommandId,
  DEFAULT_AGENT_PRESET_MAX_TOOL_CALLS,
  latestProviderTurnForAttempt,
  MessageId,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  parseMaxContextTokensThreadTag,
  parseMaxToolCallsThreadTag,
  parseMaxTurnsFallbackThreadTag,
  parsePresetThreadTag,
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
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const WRAP_UP =
  'Stop starting new work. Summarize completed results and list only unfinished work under Remaining. If finished, write "Remaining: None" and end this turn immediately.';
const PRESET_SOFT_WRAP_UP_STEER_MESSAGE = `[BUDGET WRAP-UP] Context budget or round limit nearly exhausted. ${WRAP_UP}`;
const PRESET_TOOL_STEP_WRAP_UP_STEER_MESSAGE = `[BUDGET WRAP-UP] Tool step budget nearly exhausted. ${WRAP_UP}`;

const MAX_TRACKED_RUNS = 2_048;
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
    case "run.created":
      return event.payload.status !== "preparing";
    case "run.updated":
      return event.payload.status !== "queued" && event.payload.status !== "preparing";
    case "provider-turn.updated":
    case "provider-thread.updated":
      return true;
    case "turn-item.updated":
      if (event.payload.type === "user_message")
        return event.payload.status === "pending" || event.payload.status === "completed";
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

type ToolCall = {
  ordinal: number;
  startedAt: number | undefined;
  completedAt: number | undefined;
};

function collectTools(
  runId: string,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  nodes: ReadonlyArray<OrchestrationV2ExecutionNode>,
) {
  const calls = new Map<string, ToolCall>();
  const open = new Map<string, number>();
  const background = new Set<string>();
  function finished(id: string, tool: OrchestrationV2TurnItem | OrchestrationV2ExecutionNode) {
    if (tool.status === "completed" || tool.status === "failed") return true;
    if (
      (tool.status === "running" || tool.status === "waiting" || tool.status === "pending") &&
      tool.completedAt == null
    ) {
      const start = toMillis(tool.startedAt);
      if (start !== undefined) open.set(id, start);
    }
    return false;
  }
  for (const item of items) {
    if (item.runId !== runId || !SUBSTANTIVE_TOOL_ITEM_TYPES.has(item.type)) continue;
    const id = item.nodeId ?? item.id;
    if (item.type === "subagent") {
      background.add(id);
      background.add(item.subagentId);
    } else if (item.type === "command_execution" && item.monitor) {
      background.add(id);
    }
    if (!finished(id, item)) continue;
    calls.set(id, {
      ordinal: item.ordinal,
      startedAt: toMillis(item.startedAt),
      completedAt: toMillis(item.completedAt),
    });
  }
  for (const node of nodes) {
    if (node.runId !== runId || node.kind !== "tool_call" || !finished(node.id, node)) continue;
    const item = calls.get(node.id);
    calls.set(node.id, {
      ordinal: item?.ordinal ?? Number.POSITIVE_INFINITY,
      startedAt: item?.startedAt ?? toMillis(node.startedAt),
      completedAt: item?.completedAt ?? toMillis(node.completedAt),
    });
  }
  let openStart = Infinity;
  for (const [id, start] of open) {
    if (!calls.has(id) && !background.has(id)) openStart = Math.min(openStart, start);
  }
  // A background task counts once without spanning unrelated rounds until it exits.
  for (const id of background) {
    const call = calls.get(id);
    if (call) call.completedAt = call.startedAt;
  }
  return { calls, openStart };
}

const toMillis = (value: unknown): number | undefined => {
  if (DateTime.isDateTime(value)) return DateTime.toEpochMillis(value);
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
};

const ROUND_GAP_MS = 250;

export function countToolRounds(
  runId: string,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  { calls, openStart } = collectTools(runId, turnItems, []),
): number {
  const boundaries = turnItems
    .filter(
      (item) =>
        item.runId === runId && (item.type === "assistant_message" || item.type === "reasoning"),
    )
    .map((item) => item.ordinal);
  const ordered = Array.from(calls.values()).sort(
    (a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity) || a.ordinal - b.ordinal,
  );
  let rounds = 0;
  let roundEnd = -Infinity;
  let previousOrdinal = -1;
  let previousStart = -Infinity;
  for (const call of ordered) {
    const start = call.startedAt;
    if (start === undefined) {
      rounds++;
      continue;
    }
    // A long-running parallel call keeps the full batch open, even past a text item.
    if (
      start >= roundEnd &&
      ((start - roundEnd > ROUND_GAP_MS && start - previousStart > ROUND_GAP_MS) ||
        boundaries.some((ordinal) => ordinal > previousOrdinal && ordinal < call.ordinal))
    )
      rounds++;
    roundEnd = Math.max(roundEnd, start, call.completedAt ?? start);
    // Only a finished call overlapping the open interval can anchor its round.
    if (start >= openStart || roundEnd > openStart) roundEnd = Infinity;
    previousOrdinal = call.ordinal;
    previousStart = start;
  }
  return rounds;
}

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
      if (!summary) return null;
      const files = [...new Set(item.results?.map((result) => result.fileName))].sort();
      const scope = Object.entries(item)
        .filter(
          ([key, value]) =>
            [
              "path",
              "paths",
              "directory",
              "directories",
              "dir",
              "cwd",
              "root",
              "rootPath",
              "searchPath",
              "fileName",
            ].includes(key) &&
            (Array.isArray(value) ? value : [value]).some(
              (path) => typeof path === "string" && path.trim().length > 0,
            ),
        )
        .sort(([a], [b]) => a.localeCompare(b));
      // Search labels can collapse different directories to the same basename.
      if (!files.length && !scope.length) {
        const title = (item.title ?? "").replace(item.pattern ?? "", "");
        const separator = title.lastIndexOf(" in ");
        if (separator < 0 || !/[\\/]/u.test(title.slice(separator + 4))) return null;
      }
      return JSON.stringify(["file_search", summary, item.title, files, scope]);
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

type Steer = {
  readonly rounds: number;
  readonly toolCount: number;
  readonly messageId: MessageId;
  readonly delivery: "sent" | "retry" | "failed";
  receipt?: "pending" | { rounds: number; toolCount: number };
};

type RunState = {
  readonly runId: string;
  readonly budget: ReturnType<typeof budgetFor>;
  tool?: Steer;
  context?: Steer;
  interrupted?: boolean;
  evaluating?: boolean;
};

function budgetFor(thread: OrchestrationV2AppThread) {
  const preset = parsePresetThreadTag(thread.tags);
  if (
    (thread.lineage.parentThreadId === null && !preset) ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null
  )
    return null;
  const maxContextTokens = parseMaxContextTokensThreadTag(thread.tags);
  const maxTurnsFallback = parseMaxTurnsFallbackThreadTag(thread.tags);
  const explicitTools = parseMaxToolCallsThreadTag(thread.tags);
  if (
    !preset &&
    maxContextTokens === undefined &&
    maxTurnsFallback === undefined &&
    explicitTools === undefined
  )
    return null;
  return {
    maxContextTokens,
    maxTurnsFallback,
    maxToolCalls: explicitTools ?? DEFAULT_AGENT_PRESET_MAX_TOOL_CALLS,
  };
}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const runs = new Map<ThreadId, RunState>();
  const queued = new Map<string, { threadId: ThreadId; budget: RunState["budget"] }>();
  function startState(threadId: ThreadId, runId: string, budget: RunState["budget"]): RunState {
    const entry = queued.get(runId);
    if (entry?.threadId !== threadId) return { runId, budget };
    queued.delete(runId);
    return { runId, budget: entry.budget };
  }
  const threadBudgetCache = new Map<ThreadId, ReturnType<typeof budgetFor>>();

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

  // The guard and its dispatch helpers run for each matching domain event.
  const handle: PresetBudgetGuardServiceShape["handle"] = Effect.fnUntraced(
    function* (event: OrchestrationV2DomainEvent) {
      const { threadId } = event;
      if (isBudgetLifecycleEvent(event)) {
        if (event.type === "thread.tags-updated")
          setBoundedMap(
            threadBudgetCache,
            threadId,
            budgetFor(event.payload),
            MAX_BUDGET_CACHE_THREADS,
          );
        else threadBudgetCache.delete(threadId);
        if (event.type === "thread.deleted" || event.type === "thread.archived") {
          runs.delete(threadId);
          for (const [id, entry] of queued) {
            if (entry.threadId === threadId) queued.delete(id);
          }
        }
        return;
      }
      if (!affectsBudgetEvaluation(event)) return;
      const runEvent = event.type === "run.created" || event.type === "run.updated";
      if (event.type === "run.created" && event.payload.status === "queued") {
        // The next scheduled task can replace this thread's tags before this run starts.
        const cached = threadBudgetCache.get(threadId);
        const budget =
          cached === undefined ? budgetFor(yield* projections.getThread(threadId)) : cached;
        setBoundedMap(queued, event.payload.id, { threadId, budget }, MAX_TRACKED_RUNS);
        return;
      }
      if (
        runEvent &&
        event.payload.status !== "starting" &&
        event.payload.status !== "running" &&
        event.payload.status !== "waiting"
      ) {
        queued.delete(event.payload.id);
        if (runs.get(threadId)?.runId === event.payload.id) runs.delete(threadId);
        return;
      }
      let confirmed: Steer | undefined;
      if (event.type === "turn-item.updated" && event.payload.type === "user_message") {
        const state = runs.get(threadId);
        const { runId, messageId, status } = event.payload;
        if (!state || state.runId !== runId) return;
        const steer = state.tool?.messageId === messageId ? state.tool : state.context;
        if (steer?.messageId !== messageId || steer.delivery !== "sent") return;
        // Dispatch writes an optimistic completed item. Only ordered events distinguish
        // that write from a provider receipt when projections already show completed.
        if (status === "pending") {
          steer.receipt = "pending";
          return;
        }
        if (status !== "completed" || steer.receipt !== "pending") return;
        confirmed = steer;
      }
      let prior = runs.get(threadId);
      const runId = runEvent
        ? event.payload.id
        : event.type === "turn-item.updated" || event.type === "node.updated"
          ? (event.payload.runId ?? event.runId)
          : event.runId;
      let budget =
        prior && (!runId || prior.runId === runId) ? prior.budget : threadBudgetCache.get(threadId);
      if (budget === undefined) {
        budget = budgetFor(yield* projections.getThread(threadId));
        setBoundedMap(threadBudgetCache, threadId, budget, MAX_BUDGET_CACHE_THREADS);
      }
      // Prepared MCP runs acquire their tags before release.
      if (runId && (runEvent || !prior) && prior?.runId !== runId) {
        prior = startState(threadId, runId, budget);
        budget = prior.budget;
        setBoundedMap(runs, threadId, prior, MAX_TRACKED_RUNS);
      }
      if (!budget || (runEvent && event.payload.status === "starting")) return;
      const { runs: activeRuns } = yield* projections.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["running", "waiting"],
      });
      const activeRun = activeRuns.find(
        (run) => run.status === "running" || run.status === "waiting",
      );
      if (!activeRun || (runId && runId !== activeRun.id)) return;
      if (prior && prior.runId !== activeRun.id && !runId) return;
      const state: RunState =
        prior?.runId === activeRun.id ? prior : startState(threadId, activeRun.id, budget);
      if (state.interrupted || state.evaluating) return;
      setBoundedMap(runs, threadId, state, MAX_TRACKED_RUNS);
      state.evaluating = true;
      yield* Effect.gen(function* () {
        const runKey = `${threadId}:${activeRun.id}`;
        const projection = yield* projections.getThreadRecords(
          threadId,
          ["providerTurns", "turnItems", "nodes"],
          {
            turnItemRunIds: [activeRun.id],
            turnItemTypes: SUBSTANTIVE_TOOL_ITEM_TYPES_LIST,
            providerTurnAttemptIds:
              activeRun.activeAttemptId === null ? [] : [activeRun.activeAttemptId],
          },
        );
        if (
          !state.budget ||
          projection.thread.archivedAt !== null ||
          projection.thread.deletedAt !== null
        )
          return;
        const { maxContextTokens, maxTurnsFallback, maxToolCalls } = state.budget;
        const items = projection.turnItems.filter((item) => item.runId === activeRun.id);
        const tools = collectTools(activeRun.id, items, projection.nodes);
        const completedToolCount = tools.calls.size;
        if (!completedToolCount) return;
        const interrupt = Effect.fnUntraced(function* (reason: string) {
          // An interrupt can settle the child and wake its parent during dispatch.
          yield* tagRelayNeeded(threadId, runKey, "hard").pipe(Effect.ignoreCause({ log: true }));
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make(`preset-budget:interrupt:${runKey}`),
            threadId,
            runId: activeRun.id,
            reason,
          });
          state.interrupted = true;
        });
        if (detectRepeatedToolCallLoop(items))
          return yield* interrupt("Repeated identical tool call loop detected.");

        const usedTokens = latestProviderTurnForAttempt(
          projection.providerTurns,
          activeRun.activeAttemptId,
        )?.tokenUsage?.usedTokens;
        const tokenBudget = maxContextTokens !== undefined && usedTokens !== undefined;
        const turns = tokenBudget ? undefined : maxTurnsFallback;
        const toolSoft =
          completedToolCount >= Math.min(Math.ceil(0.8 * maxToolCalls), maxToolCalls - 1);
        const tokenSoft = tokenBudget && usedTokens >= 0.85 * maxContextTokens;
        const toolHard = completedToolCount >= maxToolCalls;
        const tokenHard = tokenBudget && usedTokens >= maxContextTokens;
        const nearTurns = turns !== undefined && completedToolCount >= turns - 2;
        if (
          !confirmed &&
          !nearTurns &&
          !toolHard &&
          !tokenHard &&
          !(toolSoft && !state.tool) &&
          !(tokenSoft && !state.context)
        )
          return;
        const { turnItems: markers } = yield* projections.getThreadRecords(
          threadId,
          ["turnItems"],
          {
            turnItemRunIds: [activeRun.id],
            turnItemTypes: ["assistant_message", "reasoning"],
          },
        );
        const rounds = countToolRounds(activeRun.id, markers, tools);
        if (confirmed) confirmed.receipt = { rounds, toolCount: completedToolCount };
        const contextHard = tokenHard || (turns !== undefined && rounds >= turns);
        const contextSoft = tokenSoft || (turns !== undefined && rounds >= Math.max(1, turns - 2));
        const expired = (steer: Steer | undefined, limit: number | undefined) => {
          if (!steer) return limit === 1;
          const ceiling =
            Math.max(maxToolCalls, steer.toolCount) + Math.max(12, Math.ceil(0.2 * maxToolCalls));
          if (completedToolCount >= ceiling) return true;
          const advanced = rounds - steer.rounds;
          if (advanced >= 2) return true;
          const receipt = steer.receipt;
          return (
            receipt !== undefined &&
            receipt !== "pending" &&
            rounds > Math.max(steer.rounds, receipt.rounds) &&
            completedToolCount > Math.max(steer.toolCount, receipt.toolCount)
          );
        };
        const toolReason = "Tool step budget hard limit reached.";
        const contextReason = "Context budget hard limit reached.";
        if (toolHard && expired(state.tool, maxToolCalls)) return yield* interrupt(toolReason);
        if (contextHard && expired(state.context, turns)) return yield* interrupt(contextReason);
        if (activeRun.status === "waiting") return;

        const steer = Effect.fnUntraced(function* (kind: "context" | "tool") {
          const key = kind === "tool" ? `tool:${runKey}` : runKey;
          const messageId = MessageId.make(`message:preset-budget-steer:${key}`);
          const sent = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`preset-budget:steer:${key}`),
              threadId,
              messageId,
              text:
                kind === "tool"
                  ? PRESET_TOOL_STEP_WRAP_UP_STEER_MESSAGE
                  : PRESET_SOFT_WRAP_UP_STEER_MESSAGE,
              attachments: [],
              dispatchMode: { type: "steer_active", targetRunId: activeRun.id },
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.as(true),
              Effect.catchCause(() => Effect.succeed(false)),
            );
          if (!sent) {
            yield* Effect.logWarning("orchestration-v2.preset-budget-guard.steer-failed", {
              threadId,
              kind,
            });
            // A rejected dispatch must neither kill the batch nor reset grace on every event.
            const priorAttempt = state[kind];
            if (priorAttempt) state[kind] = { ...priorAttempt, delivery: "failed" };
            else if (kind === "tool" ? toolHard : contextHard)
              state[kind] = { rounds, toolCount: completedToolCount, messageId, delivery: "retry" };
            return;
          }
          const first = state.tool?.delivery !== "sent" && state.context?.delivery !== "sent";
          state[kind] = { rounds, toolCount: completedToolCount, messageId, delivery: "sent" };
          if (first)
            yield* tagRelayNeeded(threadId, runKey, "soft").pipe(Effect.ignoreCause({ log: true }));
          if (kind === "tool")
            yield* tagToolBudgetWrap(threadId, runKey).pipe(Effect.ignoreCause({ log: true }));
        });
        if (toolSoft && (!state.tool || state.tool.delivery === "retry")) yield* steer("tool");
        if (contextSoft && (!state.context || state.context.delivery === "retry"))
          yield* steer("context");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            state.evaluating = false;
          }),
        ),
      );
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

  return PresetBudgetGuardService.of({ start, handle });
});

export const layer = Layer.effect(PresetBudgetGuardService, make);
