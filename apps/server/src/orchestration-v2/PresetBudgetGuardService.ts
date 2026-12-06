import {
  CommandId,
  latestProviderTurnForAttempt,
  MessageId,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  parseMaxContextTokensThreadTag,
  parseMaxTurnsFallbackThreadTag,
  THREAD_TAG_RELAY_NEEDED,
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
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";

const PRESET_SOFT_WRAP_UP_STEER_MESSAGE =
  "Context budget reached 85%. Stop opening new files or starting new edits immediately. Summarize (1) Completed Results and (2) Remaining Unfinished Checklist, then finish this turn cleanly for relay handoff.";

const SUBSTANTIVE_TOOL_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
]);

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

function affectsBudgetEvaluation(event: OrchestrationV2DomainEvent): boolean {
  return (
    event.type === "provider-turn.updated" ||
    event.type === "provider-thread.updated" ||
    event.type === "turn-item.updated" ||
    event.type === "node.updated"
  );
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

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerTurnControl = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
  const contextHandoffService = yield* ContextHandoffService.ContextHandoffServiceV2;

  const softSteeredRuns = new Set<string>();
  const hardInterruptedRuns = new Set<string>();
  const latestHandoffs = new Map<ThreadId, OrchestrationV2ContextHandoff>();

  const tagRelayNeeded = (threadId: ThreadId, runKey: string, stage: "soft" | "hard") =>
    orchestrator.dispatch({
      type: "thread.tag.set",
      commandId: CommandId.make(`preset-budget:relay-tag:${stage}:${runKey}`),
      threadId,
      tag: THREAD_TAG_RELAY_NEEDED,
      tagged: true,
    });

  const handle: PresetBudgetGuardServiceShape["handle"] = Effect.fnUntraced(
    function* (event: OrchestrationV2DomainEvent) {
      if (!affectsBudgetEvaluation(event)) return;
      const projection = yield* projections.getThreadRecords(event.threadId, [
        "runs",
        "providerThreads",
        "providerTurns",
        "turnItems",
        "nodes",
      ]);
      const { thread } = projection;
      if (
        thread.lineage.parentThreadId === null ||
        thread.archivedAt !== null ||
        thread.deletedAt !== null
      ) {
        return;
      }
      const maxContextTokens = parseMaxContextTokensThreadTag(thread.tags);
      const maxTurnsFallback = parseMaxTurnsFallbackThreadTag(thread.tags);
      if (maxContextTokens === undefined && maxTurnsFallback === undefined) return;

      const activeRun = projection.runs.find(
        (run) => run.status === "running" || run.status === "waiting",
      );
      if (activeRun === undefined) return;
      const runKey = `${thread.id}:${activeRun.id}`;
      if (hardInterruptedRuns.has(runKey)) return;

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
      const activeProviderTurn =
        latestProviderTurnForAttempt(projection.providerTurns, activeRun.activeAttemptId) ??
        projection.providerTurns
          .filter((turn) => turn.providerThreadId === activeRun.providerThreadId)
          .toSorted((left, right) => right.ordinal - left.ordinal)[0];
      const usedTokens =
        activeProviderTurn?.tokenUsage?.usedTokens ?? providerThread?.contextUsage?.usedTokens;

      const useTurnsFallback = maxContextTokens === undefined || usedTokens === undefined;
      const hitHardCap =
        (maxContextTokens !== undefined &&
          usedTokens !== undefined &&
          usedTokens >= maxContextTokens) ||
        (useTurnsFallback &&
          maxTurnsFallback !== undefined &&
          completedToolCount >= maxTurnsFallback);

      if (hitHardCap) {
        hardInterruptedRuns.add(runKey);
        if (
          providerThread !== undefined &&
          providerThread.providerSessionId !== null &&
          activeProviderTurn !== undefined
        ) {
          yield* providerTurnControl
            .interrupt({
              threadId: thread.id,
              providerSessionId: providerThread.providerSessionId,
              providerThreadId: providerThread.id,
              providerTurnId: activeProviderTurn.id,
            })
            .pipe(Effect.ignoreCause({ log: true }));
        }
        if (providerThread !== undefined) {
          const createdAt = yield* DateTime.now;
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
              runs: projection.runs,
              items: projection.turnItems,
              createdAt,
            })
            .pipe(Effect.catchCause(() => Effect.undefined));
          if (handoff !== undefined) latestHandoffs.set(thread.id, handoff);
        }
        yield* tagRelayNeeded(thread.id, runKey, "hard");
        return;
      }

      const softTurnsThreshold =
        maxTurnsFallback === undefined ? undefined : Math.max(1, maxTurnsFallback - 2);
      const hitSoftCap =
        (maxContextTokens !== undefined &&
          usedTokens !== undefined &&
          usedTokens >= 0.85 * maxContextTokens) ||
        (useTurnsFallback &&
          softTurnsThreshold !== undefined &&
          completedToolCount >= softTurnsThreshold);

      if (hitSoftCap && !softSteeredRuns.has(runKey)) {
        softSteeredRuns.add(runKey);
        yield* tagRelayNeeded(thread.id, runKey, "soft");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`preset-budget:steer:${runKey}`),
          messageId: MessageId.make(`message:preset-budget-steer:${runKey}`),
          threadId: thread.id,
          text: PRESET_SOFT_WRAP_UP_STEER_MESSAGE,
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: activeRun.id },
          createdBy: "agent",
          creationSource: "server",
        });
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
          affectsBudgetEvaluation(event)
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
  )((threadId) => Effect.sync(() => latestHandoffs.get(threadId)));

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
  | ProviderTurnControlService.ProviderTurnControlServiceV2
  | ContextHandoffService.ContextHandoffServiceV2
> = Layer.effect(PresetBudgetGuardService, make);
