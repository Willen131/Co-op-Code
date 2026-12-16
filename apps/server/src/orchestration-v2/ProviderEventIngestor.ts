import {
  hasReadOnlyThreadTag,
  NodeId,
  CommandId,
  OrchestrationV2DomainEvent,
  OrchestrationV2StoredEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2PlanStep,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ModelSelection,
  parseDelegatedAttachmentIdsThreadTags,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RawEventId,
  RunAttemptId,
  RunId,
  type RuntimeRequestId,
  ThreadId,
} from "@coop-code/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";

import { AgentScope } from "@coop-code/shared/AgentScope";
import { resolveCoopMcpToolPresentation } from "@coop-code/shared/coopMcpToolPresentation";
import { COOP_TOOL_CALL_NAME, unwrapCoopGatewayToolCall } from "@coop-code/shared/mcpToolPrewarm";
import { findCustomModelContextOverride, modelSelectionsEqual } from "@coop-code/shared/model";
import {
  toOrchestrationPlanStepStatus,
  type NormalizedPlanPayload,
} from "@coop-code/shared/planToolNormalizer";
import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ContextWindowCalibration from "../provider/ContextWindowCalibration.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { UsageLimitResetFallback } from "../usage/UsageLimitSources.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as IdAllocator from "@coop-code/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@coop-code/provider-core/server/ProviderAdapter";
import { makeProviderFailureTurnItem } from "@coop-code/provider-core/server/failure";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import {
  extractCandidatePathsFromToolInput,
  isBlockedReadOnlyToolRequest,
  normalizePathForGuard,
} from "./ReadOnlyGuard.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const READ_ONLY_DECLINE_FEEDBACK =
  "Blocked by Co-op Code read-only lock: file modifications and non-allowlisted commands are forbidden.";
import {
  arePlanStepSnapshotsEqual,
  mergePlanChannelSteps,
  normalizePlanChannelFromToolItem,
  resolveTodoPlanMergeBaseline,
} from "./planChannelNormalizer.ts";
import { stripUnservedToolOutputImageBytes } from "./toolOutputImageBytes.ts";
import { boundFileChangeForStorage } from "./WireProjection.ts";

export class ProviderEventNormalizeError extends Schema.TaggedError<ProviderEventNormalizeError>()(
  "ProviderEventNormalizeError",
  {
    providerSessionId: ProviderSessionId,
    threadId: ThreadId,
    // The rejected payload cannot be validated again while reporting its normalization failure.
    eventType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to normalize provider event ${this.eventType} for thread ${this.threadId}.`;
  }
}

export class ProviderEventPublishError extends Schema.TaggedError<ProviderEventPublishError>()(
  "ProviderEventPublishError",
  {
    providerSessionId: ProviderSessionId,
    eventCount: Schema.Number,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to publish ${this.eventCount} normalized provider event(s).`;
  }
}

// A write that outlasts busy_timeout at BEGIN IMMEDIATE fails before anything
// commits, and the sink publishes only after a commit, so repeating the whole
// write is safe. Failing it would fail the run over a brief lock.
const isLockTimeout = (error: EventSink.EventSinkV2Error) =>
  SqlError.isSqlError(error.cause) && error.cause.reason._tag === "LockTimeoutError";
const retryLockTimeout = <A, R>(write: Effect.Effect<A, EventSink.EventSinkV2Error, R>) =>
  Effect.retry(write, { while: isLockTimeout, times: 2 });

export const ProviderEventIngestorV2Error = Schema.Union([
  ProviderEventNormalizeError,
  ProviderEventPublishError,
]);
export type ProviderEventIngestorV2Error = typeof ProviderEventIngestorV2Error.Type;

type TodoListPlan = Extract<OrchestrationV2PlanArtifact, { readonly kind: "todo_list" }>;

export const AUTHORITATIVE_TASK_PLAN_NATIVE_PREFIX = "mcp:task_plan:";

const PLAN_STEP_STATUS_RANK: Readonly<Record<OrchestrationV2PlanStep["status"], number>> = {
  pending: 0,
  running: 1,
  failed: 2,
  completed: 3,
};

export function mergeTodoListSteps(
  existingSteps: ReadonlyArray<OrchestrationV2PlanStep> | undefined,
  payload: NormalizedPlanPayload,
  explicitStepIndices?: ReadonlySet<number>,
): Array<OrchestrationV2PlanStep> {
  return mergePlanChannelSteps(existingSteps, {
    mode: payload.mode,
    steps: payload.steps.map((step) => ({
      id: step.id,
      text: step.title,
      status: toOrchestrationPlanStepStatus(step.status),
    })),
    ...(explicitStepIndices === undefined ? {} : { explicitStepIndices }),
  });
}

function isRegressingTodoPlanUpdate(
  existing: ReadonlyArray<OrchestrationV2PlanStep>,
  incoming: ReadonlyArray<OrchestrationV2PlanStep>,
): boolean {
  if (existing.length === 0) return false;
  if (incoming.length === 0) return true;
  const existingById = new Map(existing.map((step) => [step.id, step]));
  const existingByText = new Map(existing.map((step) => [step.text, step]));
  let regressed = false;
  for (const step of incoming) {
    const prior = existingById.get(step.id) ?? existingByText.get(step.text);
    if (prior === undefined) return false;
    const priorRank = PLAN_STEP_STATUS_RANK[prior.status];
    const nextRank = PLAN_STEP_STATUS_RANK[step.status];
    if (nextRank > priorRank) return false;
    if (nextRank < priorRank) regressed = true;
  }
  return regressed || incoming.length < existing.length;
}

function hasSidechainPlanMarker(value: unknown, depth = 0): boolean {
  if (depth >= 3 || typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.isSidechain === true) return true;
  for (const key of ["parent_tool_use_id", "parentToolUseId"]) {
    const marker = record[key];
    if (typeof marker === "string" && marker.trim().length > 0) return true;
  }
  for (const nestedKey of ["arguments", "args", "params", "input", "rawInput", "_meta"]) {
    if (hasSidechainPlanMarker(record[nestedKey], depth + 1)) return true;
  }
  return false;
}

function isSubagentOwnedNode(
  nodeId: NodeId | null,
  nodes: ReadonlyArray<OrchestrationV2ExecutionNode>,
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
): boolean {
  if (nodeId === null) return false;
  const subagentIds = new Set(subagents.map((subagent) => subagent.id));
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const visited = new Set<NodeId>();
  let cursor: NodeId | null = nodeId;
  while (cursor !== null && !visited.has(cursor)) {
    visited.add(cursor);
    if (subagentIds.has(cursor)) return true;
    const node = nodeById.get(cursor);
    if (node === undefined) return false;
    if (node.kind === "subagent") return true;
    cursor = node.parentNodeId;
  }
  return false;
}

export function withPlanStepDurations(
  plan: TodoListPlan,
  previous: TodoListPlan | undefined,
  occurredAt: DateTime.Utc,
): TodoListPlan {
  const occurredAtIso = DateTime.formatIso(occurredAt);
  const occurredAtMs = DateTime.toEpochMillis(occurredAt);
  const previousById = new Map(previous?.steps.map((step) => [step.id, step]));
  // Provider step IDs may be positional. Changed text must not inherit another task's timing.
  const previousStep = (step: TodoListPlan["steps"][number]) => {
    const prior = previousById.get(step.id);
    return prior?.text === step.text ? prior : undefined;
  };
  const hasNewTerminal = plan.steps.some((step) => {
    const prior = previousStep(step);
    return (
      (step.status === "completed" || step.status === "failed") && prior?.status !== step.status
    );
  });
  let fallbackCompletionConsumed = false;

  return {
    ...plan,
    steps: plan.steps.map((step) => {
      const prior = previousStep(step);
      const baseStep = { id: step.id, text: step.text, status: step.status };
      if (step.status === "completed" || step.status === "failed") {
        if (prior?.status === step.status) {
          return {
            ...baseStep,
            ...(prior.durationMs === undefined ? {} : { durationMs: prior.durationMs }),
            ...(prior.durationAnchorAt && { durationAnchorAt: prior.durationAnchorAt }),
          };
        }
        const durationAnchorAt =
          prior?.status === "running" || !fallbackCompletionConsumed
            ? prior?.durationAnchorAt
            : occurredAtIso;
        fallbackCompletionConsumed = true;
        const anchorMs =
          durationAnchorAt === undefined ? occurredAtMs : Date.parse(durationAnchorAt);
        const durationMs = Number.isFinite(anchorMs) ? Math.max(0, occurredAtMs - anchorMs) : 0;
        return {
          ...baseStep,
          ...(durationMs > 0 ? { durationMs } : {}),
          ...(prior?.status === "running" && durationAnchorAt && { durationAnchorAt }),
        };
      }
      if (step.status === "running") {
        return {
          ...baseStep,
          durationAnchorAt:
            prior?.status === "running" ? (prior.durationAnchorAt ?? occurredAtIso) : occurredAtIso,
        };
      }
      return {
        ...baseStep,
        durationAnchorAt:
          hasNewTerminal || prior?.status !== "pending"
            ? occurredAtIso
            : (prior.durationAnchorAt ?? occurredAtIso),
      };
    }),
  };
}

const CONVERSATION_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "completed",
  "interrupted",
  "failed",
]);

function runsOffNativeBranch(input: {
  readonly projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">;
  readonly providerThreadId: ProviderThreadId;
  readonly retainedNativeTurnIds: ReadonlySet<string>;
  readonly reportingRunId: RunId | undefined;
}): ReadonlyArray<OrchestrationV2Run> {
  const { attempts, providerTurns, runs } = input.projection;
  const nativeTurnId = (run: OrchestrationV2Run) => {
    const attempt = attempts.find((candidate) => candidate.id === run.activeAttemptId);
    if (attempt === undefined) return null;
    const ref = providerTurns.find(
      (turn) => turn.id === attempt.providerTurnId || turn.runAttemptId === attempt.id,
    )?.nativeTurnRef;
    return ref?.strength === "strong" ? ref.nativeId : null;
  };
  const settled = runs.flatMap((run) =>
    run.providerThreadId === input.providerThreadId &&
    run.id !== input.reportingRunId &&
    CONVERSATION_RUN_STATUSES.has(run.status)
      ? [{ run, nativeTurnId: nativeTurnId(run) }]
      : [],
  );
  const lastRetainedOrdinal = settled.reduce(
    (last, { run, nativeTurnId }) =>
      nativeTurnId !== null && input.retainedNativeTurnIds.has(nativeTurnId)
        ? Math.max(last, run.ordinal)
        : last,
    0,
  );
  return settled
    .filter(({ run, nativeTurnId }) =>
      nativeTurnId === null
        ? run.ordinal > lastRetainedOrdinal
        : !input.retainedNativeTurnIds.has(nativeTurnId),
    )
    .map(({ run }) => run);
}

export interface ProviderEventIngestInput {
  readonly providerSessionId: ProviderSessionId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly commandId?: CommandId;
  readonly threadId: ThreadId;
  readonly runId?: RunId;
  readonly nodeId?: NodeId;
  readonly rawEventId?: RawEventId;
  readonly event: ProviderAdapter.ProviderAdapterV2Event;
}

export interface ProviderEventIngestorV2Shape {
  readonly normalize: (
    input: ProviderEventIngestInput,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2DomainEvent>, ProviderEventIngestorV2Error>;
  readonly ingestNormalized: (
    input: ProviderEventIngestInput & {
      readonly writeIfRunCurrent?: {
        readonly runId: RunId;
        readonly activeAttemptId: RunAttemptId;
        readonly expectedStatus: OrchestrationV2Run["status"];
      };
      readonly writeIfProviderThreadOwner?: {
        readonly providerThreadId: ProviderThreadId;
        readonly runId: RunId;
        readonly activeAttemptId: RunAttemptId;
        readonly expectedLastRunOrdinal: number;
      };
    },
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, ProviderEventIngestorV2Error>;
}

export class ProviderEventIngestorV2 extends Context.Service<
  ProviderEventIngestorV2,
  ProviderEventIngestorV2Shape
>()("@coop-code/server/orchestration-v2/ProviderEventIngestor/ProviderEventIngestorV2") {}

function isGatewayPlaceholderTitle(
  title: string | null | undefined,
  rawToolName: string | null | undefined,
): boolean {
  if (title == null) return true;
  const trimmed = title.trim();
  if (trimmed.length === 0) return true;
  const lower = trimmed.toLowerCase();
  if (lower.includes(COOP_TOOL_CALL_NAME) || lower === "run a co-op code tool") return true;
  return rawToolName != null && trimmed === rawToolName.trim();
}

function normalizeCoopGatewayTurnItem(turnItem: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (turnItem.type !== "dynamic_tool") return turnItem;
  const unwrapped = unwrapCoopGatewayToolCall(turnItem.toolName ?? turnItem.title, turnItem.input);
  if (unwrapped === null || unwrapped.isHelp || unwrapped.tool === COOP_TOOL_CALL_NAME) {
    return turnItem;
  }
  const targetTool = unwrapped.tool.trim();
  if (targetTool.length === 0) return turnItem;
  const presentation = resolveCoopMcpToolPresentation(targetTool, unwrapped.args);
  const nextTitle = isGatewayPlaceholderTitle(turnItem.title, turnItem.toolName)
    ? (presentation?.displayName ?? null)
    : turnItem.title;
  return {
    ...turnItem,
    toolName: targetTool,
    input: unwrapped.args ?? turnItem.input,
    title: nextTitle,
  };
}

function compactUndefined<T extends Record<string, unknown>>(record: T): T {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)) as T;
}

const BENIGN_PROVIDER_ANNOUNCEMENT_PATTERNS: ReadonlyArray<RegExp> = [
  /changing auto mode to no longer charge for classifier requests/i,
  /no longer charge for classifier requests/i,
  /classifier requests in claude code/i,
  /billing change|pricing update|auto mode.*no longer charge/i,
];

const REAL_PROVIDER_ERROR_PATTERN =
  /\b(?:auth(?:entication|orization)?|unauthorized|invalid api key|401|403|429|rate[\s-]*limit(?:ed)?|quota|exhausted|overloaded|529|500|crash(?:ed|ing)?|exited with code|fatal|failed)\b|\berror:/i;

export function isBenignProviderAnnouncement(message: string): boolean {
  const trimmed = message.trim();
  if (trimmed.length === 0) return false;
  if (REAL_PROVIDER_ERROR_PATTERN.test(trimmed)) return false;
  return BENIGN_PROVIDER_ANNOUNCEMENT_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function extractPathTokensFromPrompt(prompt: string | undefined): ReadonlyArray<string> {
  if (!prompt) return [];
  const trimmed = prompt.trim();
  if (trimmed.length === 0) return [];
  const tokens = new Set<string>();
  if (/^(?:[a-z]:[\\/]|\/|~\/)/i.test(trimmed)) {
    tokens.add(trimmed.replace(/^["'`]+|["'`]+$/g, ""));
  }
  for (const part of trimmed.split(/\s+/)) {
    const cleaned = part.replace(/^["'`(<[]+|["'`>),.;:?]+$/g, "");
    if (
      cleaned.length > 0 &&
      (cleaned.includes("/") || cleaned.includes("\\") || /attachments/i.test(cleaned))
    ) {
      tokens.add(cleaned);
    }
  }
  return Array.from(tokens);
}

const decodeDomainEvent = Schema.decodeUnknownEffect(OrchestrationV2DomainEvent);

export const layer: Layer.Layer<
  ProviderEventIngestorV2,
  never,
  | EventSink.EventSinkV2
  | GitVcsDriver.GitVcsDriver
  | IdAllocator.IdAllocatorV2
  | ProjectionStore.ProjectionStoreV2
  | ThreadCommandExecutor.ThreadCommandExecutor
  | ProviderInstanceRegistry.ProviderInstanceRegistry
> = Layer.effect(
  ProviderEventIngestorV2,
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const agentScope = yield* AgentScope;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const usageLimitResets = yield* UsageLimitResetFallback;
    const layerServerConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const layerServerSettingsOpt = yield* Effect.serviceOption(
      ServerSettings.ServerSettingsService,
    );
    const layerCalibrationOpt = yield* Effect.serviceOption(
      ContextWindowCalibration.ContextWindowCalibrationStore,
    );
    const calibrationStore = Option.isSome(layerCalibrationOpt)
      ? layerCalibrationOpt.value
      : yield* ContextWindowCalibration.makeMemory;
    const scope = yield* Effect.scope;

    const resolveCalibrationContext =
      /* Runs inside normalize per provider event; the outer ingest boundary owns the span. */
      Effect.fnUntraced(function* (
        input: ProviderEventIngestInput,
        options: {
          readonly threadId: ThreadId;
          readonly runId?: RunId | null | undefined;
          readonly runAttemptId?: RunAttemptId | null | undefined;
          readonly providerThreadId?: ProviderThreadId | null | undefined;
          readonly fallbackMaxTokens?: number | null | undefined;
        },
      ) {
        const event = input.event;
        const incomingTurn =
          event.type === "provider_turn.updated" ? event.providerTurn : undefined;
        const item = event.type === "turn_item.updated" ? event.turnItem : undefined;
        const threadIds = options.providerThreadId == null ? [] : [options.providerThreadId];
        const records = yield* projections
          .getThreadRecords(
            options.threadId,
            ["runs", "attempts", "providerThreads", "providerTurns"],
            {
              ...(options.runId != null
                ? { runIds: [options.runId] }
                : options.runAttemptId == null
                  ? {
                      runStatuses: ["running", "starting", "waiting"],
                      ...("sessionScoped" in event && event.sessionScoped
                        ? { includeLatestRun: true }
                        : {}),
                    }
                  : {}),
              attemptIds:
                options.runAttemptId != null && options.runId == null ? [options.runAttemptId] : [],
              providerThreadIds: threadIds,
              providerTurnThreadIds: threadIds,
              latestProviderTurnUsageOnly: true,
            },
          )
          .pipe(Effect.catchCause(() => Effect.undefined));
        const providerThread = records?.providerThreads[0];
        const latest = records?.providerTurns[0];
        const targeted =
          item?.providerTurnId != null && latest?.id !== item.providerTurnId
            ? yield* projections
                .getThreadRecords(options.threadId, ["providerTurns"], {
                  providerTurnIds: [item.providerTurnId],
                  providerTurnThreadIds: threadIds,
                })
                .pipe(
                  Effect.map((rows) => rows.providerTurns[0]),
                  Effect.catchCause(() => Effect.undefined),
                )
            : undefined;
        const providerTurn = incomingTurn ?? targeted ?? latest;
        const runId = options.runId ?? records?.attempts[0]?.runId;
        const matchedRun =
          runId != null
            ? records?.runs.find((run) => run.id === runId)
            : records?.runs.findLast((run) => run.providerThreadId === options.providerThreadId);
        const modelSelection = matchedRun?.modelSelection ?? records?.thread.modelSelection;
        const instanceId =
          providerThread?.providerInstanceId ??
          modelSelection?.instanceId ??
          input.providerInstanceId;
        const rootNodeId = matchedRun?.rootNodeId ?? input.nodeId;
        const nodeId = incomingTurn?.nodeId ?? item?.nodeId;
        const owner =
          event.type === "provider_thread.updated"
            ? event.providerThread.ownerNodeId
            : providerThread?.ownerNodeId;
        const child =
          owner != null || (nodeId != null && rootNodeId != null && nodeId !== rootNodeId);
        const configured = modelSelection?.model.trim() ?? "";
        const reported = (
          providerTurn?.model ?? (latest?.id === providerTurn?.id ? latest?.model : undefined)
        )?.trim();
        const ownTurn = child
          ? providerTurn?.nodeId === (nodeId ?? owner)
          : rootNodeId == null || providerTurn?.nodeId === rootNodeId;
        const actual =
          ownTurn && reported && !/^(default|auto)$/i.test(reported) ? reported : undefined;
        const modelId = child
          ? actual?.toLowerCase() === configured.toLowerCase()
            ? ""
            : (actual ?? "")
          : actual && !/\[1m\]$/i.test(configured)
            ? actual
            : configured;
        const scopeId = runId ?? matchedRun?.id ?? providerTurn?.id;
        const projectionScope =
          scopeId == null ? undefined : String(scopeId) + ":" + options.providerThreadId;
        const runtimeSettingsOpt = Option.isSome(layerServerSettingsOpt)
          ? layerServerSettingsOpt
          : yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
        const settings =
          modelId.length > 0 && Option.isSome(runtimeSettingsOpt)
            ? yield* runtimeSettingsOpt.value.getSettings.pipe(
                Effect.catchCause(() => Effect.undefined),
              )
            : undefined;
        const instanceConfig = settings?.providerInstances?.[instanceId]?.config as
          | { readonly customModels?: unknown }
          | undefined;
        const customModelOverride = findCustomModelContextOverride(
          instanceConfig?.customModels,
          modelId,
        );
        const usageTurn = targeted?.tokenUsage ? targeted : latest;
        const refreshTurn =
          usageTurn &&
          (nodeId == null || usageTurn.nodeId === nodeId) &&
          (child || rootNodeId == null || usageTurn.nodeId === rootNodeId)
            ? usageTurn
            : undefined;
        const sharedChild = child && owner == null;
        const knownMaxTokens =
          customModelOverride?.maxContextTokens ??
          (options.fallbackMaxTokens || undefined) ??
          (sharedChild ? undefined : providerThread?.contextUsage?.maxTokens) ??
          (refreshTurn?.tokenUsage?.maxTokens || undefined) ??
          (modelId
            ? (yield* Effect.flatMap(
                instances.getInstance(instanceId),
                (instance) => instance?.snapshot.getSnapshot ?? Effect.undefined,
              ))?.models.find((model) => model.slug.toLowerCase() === modelId.toLowerCase())
                ?.maxContextTokens
            : undefined);
        const driver =
          input.event.type === "turn_item.updated" && input.event.turnItem.type === "compaction"
            ? (input.event.turnItem.driver ?? input.event.driver)
            : input.event.driver;
        return {
          driver,
          instanceId,
          modelId,
          customModelOverride,
          knownMaxTokens,
          projectionScope,
          child,
          providerThread,
          refreshTurn,
        };
      });

    const calibrateProviderThread =
      /* Runs inside normalize per provider event; the outer ingest boundary owns the span. */
      Effect.fnUntraced(function* (
        input: ProviderEventIngestInput,
        threadId: ThreadId,
        providerThread: OrchestrationV2ProviderThread,
        compactionContext?: Effect.Success<ReturnType<typeof resolveCalibrationContext>>,
      ): Effect.fn.Return<OrchestrationV2ProviderThread> {
        const rawUsage = providerThread.contextUsage;
        if (rawUsage == null) return providerThread;
        const ctx =
          compactionContext ??
          (yield* resolveCalibrationContext(input, {
            threadId,
            runId: input.runId,
            providerThreadId: providerThread.id,
            fallbackMaxTokens: rawUsage.maxTokens,
          }));
        if (ctx.modelId.length === 0) return providerThread;
        const compactsAutomatically =
          rawUsage.compactsAutomatically ?? ctx.providerThread?.contextUsage?.compactsAutomatically;
        if (
          !ctx.child &&
          compactionContext === undefined &&
          compactsAutomatically !== false &&
          ctx.projectionScope !== undefined
        ) {
          yield* calibrationStore.observeUsageWithoutCompaction({
            projectionScope: ctx.projectionScope,
            maxTokens: ctx.knownMaxTokens,
            driver: ctx.driver,
            instanceId: ctx.instanceId,
            modelId: ctx.modelId,
            usedTokens: rawUsage.usedTokens,
          });
        }
        const budget = yield* calibrationStore.resolveEffectiveContextBudget({
          driver: ctx.driver,
          instanceId: ctx.instanceId,
          modelId: ctx.modelId,
          reportedMaxTokens: ctx.knownMaxTokens,
          reportedThreshold: rawUsage.autoCompactThreshold,
          reportedSource: rawUsage.autoCompactThresholdSource,
          customModelOverride: ctx.customModelOverride,
        });
        const {
          maxTokens: _prevMax,
          autoCompactThreshold: _prevThreshold,
          autoCompactThresholdSource: _prevSource,
          ...restUsage
        } = rawUsage;
        const includeThreshold =
          compactsAutomatically !== false && budget.autoCompactThreshold !== undefined;
        return {
          ...providerThread,
          contextUsage: {
            ...restUsage,
            ...(compactsAutomatically === undefined ? {} : { compactsAutomatically }),
            ...(budget.maxTokens !== null ? { maxTokens: budget.maxTokens } : {}),
            ...(includeThreshold
              ? {
                  autoCompactThreshold: budget.autoCompactThreshold,
                  ...(budget.autoCompactThresholdSource !== undefined
                    ? { autoCompactThresholdSource: budget.autoCompactThresholdSource }
                    : {}),
                }
              : {}),
          },
        };
      });

    const calibrateProviderTurn =
      /* Runs inside normalize per provider event; the outer ingest boundary owns the span. */
      Effect.fnUntraced(function* (
        input: ProviderEventIngestInput,
        providerTurn: OrchestrationV2ProviderTurn,
        eventThreadId: ThreadId | undefined,
        compactionContext?: Effect.Success<ReturnType<typeof resolveCalibrationContext>>,
      ): Effect.fn.Return<OrchestrationV2ProviderTurn> {
        const rawUsage = providerTurn.tokenUsage;
        if (rawUsage === undefined) return providerTurn;
        const ctx =
          compactionContext ??
          (yield* resolveCalibrationContext(input, {
            threadId: eventThreadId ?? input.threadId,
            runId: input.runId,
            runAttemptId: providerTurn.runAttemptId,
            providerThreadId: providerTurn.providerThreadId,
            fallbackMaxTokens: rawUsage.maxTokens,
          }));
        if (ctx.modelId.length === 0) return providerTurn;
        const enabled =
          rawUsage.compactsAutomatically !== false &&
          ctx.providerThread?.contextUsage?.compactsAutomatically !== false;
        if (
          !ctx.child &&
          enabled &&
          compactionContext === undefined &&
          ctx.projectionScope !== undefined
        ) {
          yield* calibrationStore.observeUsageWithoutCompaction({
            projectionScope: ctx.projectionScope,
            maxTokens: ctx.knownMaxTokens,
            driver: ctx.driver,
            instanceId: ctx.instanceId,
            modelId: ctx.modelId,
            usedTokens: rawUsage.usedTokens,
          });
        }
        const budget = yield* calibrationStore.resolveEffectiveContextBudget({
          driver: ctx.driver,
          instanceId: ctx.instanceId,
          modelId: ctx.modelId,
          reportedMaxTokens: ctx.knownMaxTokens,
          reportedThreshold: rawUsage.autoCompactThreshold,
          reportedSource: rawUsage.autoCompactThresholdSource,
          customModelOverride: ctx.customModelOverride,
        });
        const {
          autoCompactThreshold: _prevThreshold,
          autoCompactThresholdSource: _prevSource,
          ...restUsage
        } = rawUsage;
        return {
          ...providerTurn,
          tokenUsage: {
            ...restUsage,
            ...(budget.maxTokens !== null
              ? { maxTokens: budget.maxTokens }
              : rawUsage.maxTokens !== undefined
                ? { maxTokens: rawUsage.maxTokens }
                : {}),
            ...(enabled && budget.autoCompactThreshold !== undefined
              ? {
                  autoCompactThreshold: budget.autoCompactThreshold,
                  ...(budget.autoCompactThresholdSource !== undefined
                    ? { autoCompactThresholdSource: budget.autoCompactThresholdSource }
                    : {}),
                }
              : {}),
          },
        };
      });

    const makeDomainEvent =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (
        input: ProviderEventIngestInput,
        payloadInput: {
          readonly type: OrchestrationV2DomainEvent["type"];
          readonly payload: OrchestrationV2DomainEvent["payload"];
          readonly threadId?: ThreadId;
          readonly runId?: RunId | null;
          readonly nodeId?: NodeId | null;
          readonly occurredAt?: DateTime.Utc;
        },
      ) {
        const threadId = payloadInput.threadId ?? input.threadId;
        const eventId = yield* idAllocator.allocate.event({
          threadId,
          providerSessionId: input.providerSessionId,
        });
        const occurredAt = payloadInput.occurredAt ?? (yield* DateTime.now);
        return yield* decodeDomainEvent(
          compactUndefined({
            id: eventId,
            type: payloadInput.type,
            threadId,
            runId: payloadInput.runId ?? input.runId,
            nodeId: payloadInput.nodeId ?? input.nodeId,
            driver: input.event.driver,
            providerInstanceId: input.providerInstanceId,
            rawEventId: input.rawEventId,
            occurredAt,
            payload: payloadInput.payload,
          }),
        );
      });

    const dismissNativeUserInputs = Effect.fn("ProviderEventIngestor.dismissNativeUserInputs")(
      function* (
        input: ProviderEventIngestInput,
        providerTurnId: ProviderTurnId,
        threadId = input.threadId,
        retained: ReadonlyArray<RuntimeRequestId> = [],
      ) {
        const pending = yield* projections.getPendingNativeUserInputs(threadId, providerTurnId);
        const now = yield* DateTime.now;
        const events: Array<OrchestrationV2DomainEvent> = [];
        const kept = new Set(retained);
        for (const request of pending.runtimeRequests) {
          if (kept.has(request.id)) continue;
          events.push(
            yield* makeDomainEvent(input, {
              type: "runtime-request.updated",
              threadId,
              nodeId: request.nodeId,
              payload: { ...request, status: "cancelled", resolvedAt: now },
            }),
          );
        }
        for (const node of pending.nodes) {
          if (node.runtimeRequestId !== null && kept.has(node.runtimeRequestId)) continue;
          events.push(
            yield* makeDomainEvent(input, {
              type: "node.updated",
              threadId,
              nodeId: node.id,
              runId: node.runId,
              payload: { ...node, status: "cancelled", completedAt: now },
            }),
          );
        }
        for (const item of pending.turnItems) {
          if (item.type === "user_input_request" && kept.has(item.requestId)) continue;
          events.push(
            yield* makeDomainEvent(input, {
              type: "turn-item.updated",
              threadId,
              nodeId: item.nodeId,
              runId: item.runId,
              payload: { ...item, status: "cancelled", completedAt: now, updatedAt: now },
            }),
          );
        }
        return events;
      },
    );

    /** Providers may reveal native subagent models late; lock full-row updates against concurrent thread commands. */
    const syncSubagentThreadModel = Effect.fn("ProviderEventIngestor.syncSubagentThreadModel")(
      function* (input: ProviderEventIngestInput, subagent: OrchestrationV2Subagent) {
        const { childThreadId, model } = subagent;
        if (
          subagent.origin !== "provider_native" ||
          childThreadId === null ||
          (model === null && subagent.modelSelection === undefined)
        ) {
          return [];
        }
        const reportedSelection = ({ modelSelection }: { modelSelection: ModelSelection }) =>
          subagent.modelSelection ??
          (model === null || model === modelSelection.model
            ? modelSelection
            : { instanceId: modelSelection.instanceId, model });
        const staleThread = projections.getThread(childThreadId).pipe(
          Effect.map((thread) =>
            modelSelectionsEqual(thread.modelSelection, reportedSelection(thread)) ? null : thread,
          ),
          Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
        );
        if ((yield* staleThread) === null) return [];
        return yield* threadCommands.withLock(
          childThreadId,
          Effect.gen(function* () {
            const thread = yield* staleThread;
            if (thread === null) return [];
            const now = yield* DateTime.now;
            const event = yield* makeDomainEvent(input, {
              type: "thread.model-selection-updated",
              threadId: thread.id,
              payload: {
                ...thread,
                modelSelection: reportedSelection(thread),
                updatedAt: now,
              },
              occurredAt: now,
            });
            return yield* eventSink.write({ events: [event] }).pipe(retryLockTimeout);
          }),
        );
      },
    );

    /** Retire rewound runs like CheckpointRollbackService; retain the reporting run and its lastRunOrdinal. */
    const rollBackRewoundRuns = Effect.fn("ProviderEventIngestor.rollBackRewoundRuns")(function* (
      input: ProviderEventIngestInput,
      rewind: {
        readonly threadId: ThreadId;
        readonly providerThreadId: ProviderThreadId;
        readonly retainedNativeTurnIds: ReadonlySet<string>;
      },
    ) {
      const projection = yield* projections.getThreadRecords(rewind.threadId, [
        "runs",
        "attempts",
        "providerTurns",
        "nodes",
        "checkpoints",
      ]);
      const runs = runsOffNativeBranch({
        projection,
        providerThreadId: rewind.providerThreadId,
        retainedNativeTurnIds: rewind.retainedNativeTurnIds,
        reportingRunId: input.runId,
      });
      if (runs.length === 0) return [];
      const now = yield* DateTime.now;
      const eventId = () =>
        idAllocator.allocate.event({
          threadId: rewind.threadId,
          providerSessionId: input.providerSessionId,
        });
      const runIds = new Set(runs.map((run) => run.id));
      const events: Array<OrchestrationV2DomainEvent> = [];
      for (const checkpoint of projection.checkpoints) {
        if (checkpoint.status !== "ready" || checkpoint.runId === null) continue;
        if (!runIds.has(checkpoint.runId)) continue;
        events.push({
          id: yield* eventId(),
          type: "checkpoint.captured",
          threadId: rewind.threadId,
          runId: checkpoint.runId,
          nodeId: checkpoint.nodeId,
          providerInstanceId: input.providerInstanceId,
          occurredAt: now,
          payload: { ...checkpoint, status: "stale" },
        });
      }
      for (const run of runs) {
        const rootNode = projection.nodes.find((node) => node.id === run.rootNodeId);
        events.push({
          id: yield* eventId(),
          type: "run.updated",
          threadId: rewind.threadId,
          runId: run.id,
          ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, status: "rolled_back", completedAt: now },
        });
        if (rootNode !== undefined) {
          events.push({
            id: yield* eventId(),
            type: "node.updated",
            threadId: rewind.threadId,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...rootNode, status: "rolled_back", completedAt: now },
          });
        }
      }
      return events;
    });

    const synthesizePlanEventsFromToolItem = Effect.fnUntraced(function* (
      input: ProviderEventIngestInput,
      turnItem: OrchestrationV2TurnItem,
    ) {
      if (turnItem.type !== "dynamic_tool") return [];
      if (turnItem.parentItemId !== null) return [];
      if (
        turnItem.status === "failed" ||
        turnItem.status === "cancelled" ||
        turnItem.status === "interrupted"
      ) {
        return [];
      }
      if (hasSidechainPlanMarker(turnItem.input) || hasSidechainPlanMarker(turnItem.output)) {
        return [];
      }
      const normalized = normalizePlanChannelFromToolItem({
        toolName: turnItem.toolName,
        title: turnItem.title,
        input: turnItem.input,
        output: turnItem.output,
      });
      if (normalized === null) return [];
      const records = yield* projections
        .getThreadRecords(turnItem.threadId, ["nodes", "subagents", "plans", "turnItems", "runs"], {
          includeLatestRun: true,
          turnItemTypes: ["todo_list"],
          ...(turnItem.runId === null || normalized.mode === "merge"
            ? {}
            : { turnItemRunIds: [turnItem.runId] }),
        })
        .pipe(
          Effect.catchTags({
            ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
          }),
        );
      if (records === null) return [];
      if (isSubagentOwnedNode(turnItem.nodeId, records.nodes, records.subagents)) return [];
      const todoItemsByPlanId = new Map(
        records.turnItems.flatMap((item) =>
          item.type === "todo_list" ? [[item.planId, item]] : [],
        ),
      );
      const { currentRunPlan: existingPlan, baselinePlan } = resolveTodoPlanMergeBaseline({
        mode: normalized.mode,
        plans: records.plans,
        runs: records.runs,
        currentRunId: turnItem.runId,
        isAuthoritativePlanId: (planId) =>
          todoItemsByPlanId
            .get(planId)
            ?.nativeItemRef?.nativeId?.startsWith(AUTHORITATIVE_TASK_PLAN_NATIVE_PREFIX) === true,
      });
      const existingTodoItem =
        existingPlan === undefined ? undefined : todoItemsByPlanId.get(existingPlan.id);
      const nextSteps = mergePlanChannelSteps(baselinePlan?.steps, normalized);
      if (nextSteps.length === 0 && existingPlan === undefined) {
        return [];
      }
      const nextExplanation = normalized.explanation ?? baselinePlan?.explanation;
      if (
        existingPlan !== undefined &&
        arePlanStepSnapshotsEqual(existingPlan.steps, nextSteps) &&
        nextExplanation === existingPlan.explanation
      ) {
        return [];
      }
      const existingIsAuthoritative =
        existingTodoItem?.nativeItemRef?.nativeId?.startsWith(
          AUTHORITATIVE_TASK_PLAN_NATIVE_PREFIX,
        ) === true;
      if (
        existingPlan !== undefined &&
        (existingIsAuthoritative || normalized.tool === "task_plan") &&
        isRegressingTodoPlanUpdate(existingPlan.steps, nextSteps)
      ) {
        return [];
      }
      const now = yield* DateTime.now;
      const driver = input.event.driver;
      const nativeItemId = `tool:plan:${turnItem.runId ?? turnItem.threadId}`;
      const planId =
        existingPlan?.id ??
        (yield* idAllocator.allocate.plan({
          threadId: turnItem.threadId,
          ...(turnItem.runId === null ? {} : { runId: turnItem.runId }),
          driver,
        }));
      const nodeId =
        existingPlan?.nodeId ?? idAllocator.derive.nodeFromProviderItem({ driver, nativeItemId });
      const todoItemId =
        existingTodoItem?.id ??
        idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId });
      const run = records.runs.find((candidate) => candidate.id === turnItem.runId);
      const rootNodeId = run?.rootNodeId ?? turnItem.nodeId ?? nodeId;
      const completed =
        nextSteps.length > 0 && nextSteps.every((step) => step.status === "completed");
      const plan = withPlanStepDurations(
        {
          id: planId,
          threadId: turnItem.threadId,
          runId: turnItem.runId,
          nodeId,
          kind: "todo_list",
          status: completed ? "completed" : "active",
          steps: nextSteps,
          ...(nextExplanation === undefined ? {} : { explanation: nextExplanation }),
        },
        baselinePlan,
        now,
      );
      const startedAt = existingTodoItem?.startedAt ?? now;
      const nativeItemRef = existingTodoItem?.nativeItemRef ?? {
        driver,
        nativeId: nativeItemId,
        strength: "weak" as const,
      };
      let maxOrdinal = turnItem.ordinal;
      if (existingTodoItem === undefined) {
        for (const item of records.turnItems) {
          if (item.runId === turnItem.runId && item.ordinal > maxOrdinal) {
            maxOrdinal = item.ordinal;
          }
        }
      }
      const ordinal = existingTodoItem?.ordinal ?? maxOrdinal + 1;
      return [
        yield* makeDomainEvent(input, {
          type: "node.updated",
          threadId: turnItem.threadId,
          runId: turnItem.runId,
          nodeId,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId: turnItem.threadId,
            runId: turnItem.runId,
            parentNodeId: rootNodeId === nodeId ? null : rootNodeId,
            rootNodeId,
            kind: "todo_list",
            status: completed ? "completed" : "running",
            countsForRun: false,
            providerThreadId: turnItem.providerThreadId,
            providerTurnId: turnItem.providerTurnId,
            nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt,
            completedAt: completed ? now : null,
          },
        }),
        yield* makeDomainEvent(input, {
          type: "plan.updated",
          threadId: turnItem.threadId,
          runId: turnItem.runId,
          nodeId,
          occurredAt: now,
          payload: plan,
        }),
        yield* makeDomainEvent(input, {
          type: "turn-item.updated",
          threadId: turnItem.threadId,
          runId: turnItem.runId,
          nodeId,
          occurredAt: now,
          payload: {
            id: todoItemId,
            threadId: turnItem.threadId,
            runId: turnItem.runId,
            nodeId,
            providerThreadId: turnItem.providerThreadId,
            providerTurnId: turnItem.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            type: "todo_list",
            status: completed ? "completed" : "running",
            title: null,
            planId,
            steps: plan.steps,
            ...(plan.explanation === undefined ? {} : { explanation: plan.explanation }),
            startedAt,
            completedAt: completed ? now : null,
            updatedAt: now,
          },
        }),
      ];
    });

    const normalize: ProviderEventIngestorV2Shape["normalize"] =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(
        function* (input) {
          switch (input.event.type) {
            case "app_thread.created": {
              const offered = input.event.appThread;
              const existing = yield* projections.findThread(offered.id);
              if (existing?.deletedAt != null) return [];
              if (existing === null) {
                if (yield* projections.wasThreadDeleted(offered.id)) return [];
                const parentId = offered.lineage.parentThreadId;
                if (parentId !== null && (yield* projections.wasThreadDeleted(parentId))) return [];
              }
              if (
                existing !== null &&
                (input.event.createOnly === true ||
                  (existing.title === offered.title &&
                    modelSelectionsEqual(existing.modelSelection, offered.modelSelection)))
              )
                return [];
              const now = yield* DateTime.now;
              return [
                yield* makeDomainEvent(input, {
                  type: existing === null ? "thread.created" : "thread.metadata-updated",
                  threadId: offered.id,
                  payload:
                    existing === null
                      ? offered
                      : {
                          ...existing,
                          title: offered.title,
                          modelSelection: offered.modelSelection,
                          updatedAt: now,
                        },
                  occurredAt: now,
                }),
              ];
            }
            case "provider_session.updated":
              return [
                yield* makeDomainEvent(input, {
                  type: "provider-session.updated",
                  payload: input.event.providerSession,
                }),
              ];
            case "provider_thread.updated": {
              const threadId = input.event.providerThread.appThreadId ?? input.threadId;
              const calibratedThread = yield* calibrateProviderThread(
                input,
                threadId,
                input.event.providerThread,
              );
              const updated = yield* makeDomainEvent(input, {
                type: "provider-thread.updated",
                threadId,
                payload: calibratedThread,
              });
              return input.event.retainedNativeTurnIds === undefined
                ? [updated]
                : [
                    updated,
                    ...(yield* rollBackRewoundRuns(input, {
                      threadId,
                      providerThreadId: calibratedThread.id,
                      retainedNativeTurnIds: new Set(input.event.retainedNativeTurnIds),
                    })),
                  ];
            }
            case "provider_turn.updated": {
              const calibratedTurn = yield* calibrateProviderTurn(
                input,
                input.event.providerTurn,
                input.event.threadId,
              );
              return [
                ...(["completed", "interrupted", "failed", "cancelled"].includes(
                  calibratedTurn.status,
                )
                  ? yield* dismissNativeUserInputs(
                      input,
                      calibratedTurn.id,
                      input.event.threadId,
                      input.event.retainedRuntimeRequestIds,
                    )
                  : []),
                yield* makeDomainEvent(input, {
                  type: "provider-turn.updated",
                  ...(input.event.threadId === undefined ? {} : { threadId: input.event.threadId }),
                  payload: calibratedTurn,
                  nodeId: calibratedTurn.nodeId,
                }),
              ];
            }
            case "node.updated":
              // Adapters send an unchanged node again with each text delta. Compare with the
              // stored node, not the last one sent, because the server also writes nodes.
              if (yield* projections.isNodeStored(input.event.node)) return [];
              return [
                yield* makeDomainEvent(input, {
                  type: "node.updated",
                  threadId: input.event.node.threadId,
                  payload: input.event.node,
                  runId: input.event.node.runId,
                  nodeId: input.event.node.id,
                }),
              ];
            case "subagent.updated":
              return [
                yield* makeDomainEvent(input, {
                  type: "subagent.updated",
                  threadId: input.event.subagent.threadId,
                  payload: input.event.subagent,
                  runId: input.event.subagent.runId,
                  nodeId: input.event.subagent.id,
                }),
              ];
            case "message.updated":
              return [
                yield* makeDomainEvent(input, {
                  type: "message.updated",
                  threadId: input.event.message.threadId,
                  payload: input.event.message,
                  runId: input.event.message.runId,
                  nodeId: input.event.message.nodeId,
                }),
              ];
            case "turn_item.updated": {
              const normalizedTurnItem = boundFileChangeForStorage(
                stripUnservedToolOutputImageBytes(
                  normalizeCoopGatewayTurnItem(input.event.turnItem),
                ),
              );
              const turnItem =
                normalizedTurnItem.type === "system_notice" &&
                isBenignProviderAnnouncement(normalizedTurnItem.message)
                  ? { ...normalizedTurnItem, level: "info" as const }
                  : normalizedTurnItem;
              const itemEvent = yield* makeDomainEvent(input, {
                type: "turn-item.updated",
                threadId: turnItem.threadId,
                payload: turnItem,
                runId: turnItem.runId,
                nodeId: turnItem.nodeId,
              });
              if (
                turnItem.type === "compaction" &&
                turnItem.status === "completed" &&
                turnItem.trigger === "auto" &&
                turnItem.beforeTokenCount !== undefined &&
                turnItem.beforeTokenCount > 0
              ) {
                const ctx = yield* resolveCalibrationContext(input, {
                  threadId: turnItem.threadId,
                  runId: turnItem.runId ?? input.runId,
                  providerThreadId: turnItem.providerThreadId,
                });
                if (!ctx.child && ctx.modelId.length > 0) {
                  yield* calibrationStore.recordAutoCompaction({
                    driver: ctx.driver,
                    instanceId: ctx.instanceId,
                    modelId: ctx.modelId,
                    beforeTokenCount: turnItem.beforeTokenCount,
                    maxTokens: ctx.knownMaxTokens,
                    trigger: turnItem.trigger,
                    compactionItemId: turnItem.id,
                  });
                  const events = [itemEvent];
                  const { providerThread, refreshTurn } = ctx;
                  if (providerThread?.contextUsage) {
                    const calibrated = yield* calibrateProviderThread(
                      input,
                      turnItem.threadId,
                      providerThread,
                      ctx,
                    );
                    if (
                      calibrated.contextUsage?.autoCompactThreshold !==
                        providerThread.contextUsage.autoCompactThreshold ||
                      calibrated.contextUsage?.autoCompactThresholdSource !==
                        providerThread.contextUsage.autoCompactThresholdSource ||
                      calibrated.contextUsage?.maxTokens !== providerThread.contextUsage.maxTokens
                    ) {
                      events.push(
                        yield* makeDomainEvent(input, {
                          type: "provider-thread.updated",
                          threadId: turnItem.threadId,
                          payload: calibrated,
                        }),
                      );
                    }
                  }
                  if (refreshTurn?.tokenUsage) {
                    const calibrated = yield* calibrateProviderTurn(
                      input,
                      refreshTurn,
                      turnItem.threadId,
                      ctx,
                    );
                    if (
                      calibrated.tokenUsage?.autoCompactThreshold !==
                        refreshTurn.tokenUsage.autoCompactThreshold ||
                      calibrated.tokenUsage?.autoCompactThresholdSource !==
                        refreshTurn.tokenUsage.autoCompactThresholdSource ||
                      calibrated.tokenUsage?.maxTokens !== refreshTurn.tokenUsage.maxTokens
                    ) {
                      events.push(
                        yield* makeDomainEvent(input, {
                          type: "provider-turn.updated",
                          threadId: turnItem.threadId,
                          nodeId: refreshTurn.nodeId,
                          payload: calibrated,
                        }),
                      );
                    }
                  }
                  return events;
                }
                return [itemEvent];
              }
              const planEvents = yield* synthesizePlanEventsFromToolItem(input, turnItem);
              return planEvents.length === 0 ? [itemEvent] : [itemEvent, ...planEvents];
            }
            case "runtime_request.updated": {
              const targetThreadId = input.event.threadId ?? input.threadId;
              const request = input.event.runtimeRequest;
              let payload = request;
              if (request.status === "pending") {
                const thread = yield* projections
                  .getThread(targetThreadId)
                  .pipe(Effect.catchCause(() => Effect.undefined));
                if (thread !== undefined && hasReadOnlyThreadTag(thread.tags)) {
                  const relatedItems = yield* projections
                    .getThreadRecords(targetThreadId, ["turnItems"], {
                      nodeIds: [request.nodeId],
                    })
                    .pipe(
                      Effect.map((records) => records.turnItems),
                      Effect.catchCause(() => Effect.succeed([])),
                    );
                  const nodeItems = relatedItems.filter((item) => item.nodeId === request.nodeId);
                  const cmdItem = nodeItems.find((item) => item.type === "command_execution");
                  const approvalItem = nodeItems.find(
                    (item) => item.type === "approval_request" && item.requestId === request.id,
                  );
                  const rawDynItem = nodeItems.find((item) => item.type === "dynamic_tool");
                  const dynItem = rawDynItem ? normalizeCoopGatewayTurnItem(rawDynItem) : undefined;
                  const fileSearchItem = nodeItems.find((item) => item.type === "file_search");
                  const rawPrompt =
                    approvalItem?.type === "approval_request" ? approvalItem.prompt : undefined;
                  const targetPaths = Array.from(
                    new Set([
                      ...extractCandidatePathsFromToolInput(
                        dynItem?.type === "dynamic_tool" ? dynItem.input : undefined,
                      ),
                      ...extractCandidatePathsFromToolInput(
                        cmdItem?.type === "command_execution" ? cmdItem.input : undefined,
                      ),
                      ...extractCandidatePathsFromToolInput(rawPrompt),
                      ...extractPathTokensFromPrompt(rawPrompt),
                      ...(fileSearchItem?.type === "file_search" && fileSearchItem.pattern
                        ? [fileSearchItem.pattern]
                        : []),
                    ]),
                  );
                  const runtimeServerConfigOpt = Option.isSome(layerServerConfigOpt)
                    ? layerServerConfigOpt
                    : yield* Effect.serviceOption(ServerConfig.ServerConfig);
                  const attachmentsDir = Option.isSome(runtimeServerConfigOpt)
                    ? runtimeServerConfigOpt.value.attachmentsDir
                    : undefined;
                  const allowedAttachmentPaths =
                    attachmentsDir === undefined
                      ? undefined
                      : new Set(
                          parseDelegatedAttachmentIdsThreadTags(thread.tags)
                            .map((attachmentId) =>
                              resolveAttachmentPathById({ attachmentsDir, attachmentId }),
                            )
                            .filter((resolved): resolved is string => resolved !== null)
                            .map((resolved) => normalizePathForGuard(resolved)),
                        );
                  if (
                    isBlockedReadOnlyToolRequest({
                      kind: request.kind,
                      command: cmdItem?.type === "command_execution" ? cmdItem.input : undefined,
                      prompt: rawPrompt,
                      toolName:
                        dynItem?.type === "dynamic_tool" ? dynItem.toolName : approvalItem?.title,
                      targetPaths,
                      attachmentsDir,
                      allowedAttachmentPaths,
                    })
                  ) {
                    const resolvedAt = yield* DateTime.now;
                    payload = {
                      ...request,
                      status: "resolved",
                      decision: "decline",
                      ...(request.responseCapability.type === "live" &&
                      request.responseCapability.supportsFeedback === true
                        ? { feedback: READ_ONLY_DECLINE_FEEDBACK }
                        : {}),
                      resolvedAt,
                    };
                  }
                }
              }
              if (
                payload.status === "resolved" &&
                (yield* projections.getRuntimeRequest(targetThreadId, request.id))?.status ===
                  "resolved"
              )
                return [];
              return [
                yield* makeDomainEvent(input, {
                  type: "runtime-request.updated",
                  ...(input.event.threadId === undefined ? {} : { threadId: input.event.threadId }),
                  payload,
                  nodeId: request.nodeId,
                }),
              ];
            }
            case "plan.updated": {
              const occurredAt = yield* DateTime.now;
              const plan = input.event.plan;
              const previous =
                plan.kind === "todo_list"
                  ? yield* projections.getPlan(plan.threadId, plan.id)
                  : undefined;
              if (
                plan.kind === "todo_list" &&
                previous?.kind === "todo_list" &&
                previous.runId === plan.runId &&
                previous.status === plan.status &&
                previous.explanation === plan.explanation &&
                arePlanStepSnapshotsEqual(previous.steps, plan.steps)
              ) {
                return [];
              }
              const payload =
                plan.kind === "todo_list"
                  ? withPlanStepDurations(
                      plan,
                      previous?.kind === "todo_list" ? previous : undefined,
                      input.event.observedAt ?? occurredAt,
                    )
                  : plan;
              return [
                yield* makeDomainEvent(input, {
                  type: "plan.updated",
                  threadId: plan.threadId,
                  payload,
                  runId: plan.runId,
                  nodeId: plan.nodeId,
                  occurredAt,
                }),
              ];
            }
            case "steer.updated": {
              const item = yield* projections.getTurnItem({
                threadId: input.event.threadId,
                itemId: idAllocator.derive.userTurnItem({ messageId: input.event.messageId }),
              });
              if (
                item?.type !== "user_message" ||
                item.status === input.event.status ||
                (item.status !== "pending" && item.status !== "completed")
              ) {
                return [];
              }
              const occurredAt = yield* DateTime.now;
              return [
                yield* makeDomainEvent(input, {
                  type: "turn-item.updated",
                  threadId: item.threadId,
                  payload: {
                    ...item,
                    status: input.event.status,
                    completedAt: input.event.status === "pending" ? null : occurredAt,
                    updatedAt: occurredAt,
                  },
                  runId: item.runId,
                  nodeId: item.nodeId,
                  occurredAt,
                }),
              ];
            }
            case "background_work.updated":
              return [];
            case "command_output.delta":
            case "prompt_suggestion.updated":
              // The session manager serves these to clients before ingestion.
              return [];
            case "turn.terminal":
              const dismissed = yield* dismissNativeUserInputs(
                input,
                input.event.providerTurnId,
                undefined,
                input.event.retainedRuntimeRequestIds,
              );
              if (input.event.status !== "failed") {
                return dismissed;
              }
              const occurredAt = yield* DateTime.now;
              const reported = (yield* agentScope.oomKilled(input.threadId))
                ? { ...input.event.failure, message: "Killed: out of memory.", code: "oom_kill" }
                : input.event.failure;
              // A proxied CLI can drop the reset time; the hub still knows when its pool refills.
              const endpoint =
                reported.class === "usage_limit" && reported.resetAt == null
                  ? (yield* Effect.flatMap(
                      instances.getInstance(input.providerInstanceId),
                      (instance) => instance?.snapshot.getSnapshot ?? Effect.undefined,
                    ))?.auth.endpoint
                  : undefined;
              const hubResetAt =
                endpoint === undefined
                  ? null
                  : yield* Effect.gen(function* () {
                      // The failing run's model, which may differ from a selection changed mid-turn.
                      const { runs } =
                        input.runId === undefined
                          ? { runs: [] }
                          : yield* projections.getThreadRecords(input.threadId, ["runs"], {
                              runIds: [input.runId],
                            });
                      return (
                        runs[0]?.modelSelection ??
                        (yield* projections.getThread(input.threadId)).modelSelection
                      ).model;
                    }).pipe(
                      Effect.orElseSucceed(() => null),
                      Effect.flatMap((model) =>
                        usageLimitResets.resetAt(input.event.driver, endpoint, model),
                      ),
                    );
              const failure = hubResetAt === null ? reported : { ...reported, resetAt: hubResetAt };
              return [
                ...dismissed,
                yield* makeDomainEvent(input, {
                  type: "turn-item.updated",
                  payload: makeProviderFailureTurnItem({
                    driver: input.event.driver,
                    threadId: input.threadId,
                    runId: input.runId ?? null,
                    nodeId: input.nodeId ?? null,
                    providerThreadId: input.event.providerThreadId,
                    providerTurnId: input.event.providerTurnId,
                    itemOrdinal: input.event.failureItemOrdinal,
                    failure,
                    ...(input.event.retry === undefined ? {} : { retry: input.event.retry }),
                    ...(input.event.retryStartedAt === undefined
                      ? {}
                      : { retryStartedAt: input.event.retryStartedAt }),
                    occurredAt,
                  }),
                }),
              ];
          }
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError(
              (cause) =>
                new ProviderEventNormalizeError({
                  providerSessionId: input.providerSessionId,
                  threadId: input.threadId,
                  eventType: input.event.type,
                  cause,
                }),
            ),
          ),
      );

    return ProviderEventIngestorV2.of({
      normalize,
      ingestNormalized:
        /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
        Effect.fnUntraced(
          function* (input) {
            const events = yield* normalize(input);
            if (events.length === 0) {
              return [];
            }
            const mapWriteError = (cause: unknown) =>
              new ProviderEventPublishError({
                providerSessionId: input.providerSessionId,
                eventCount: events.length,
                cause,
              });
            if (input.writeIfProviderThreadOwner !== undefined) {
              const ownerResult = yield* eventSink
                .writeIfProviderThreadOwner({
                  guardPendingUserInputCancellations: true,
                  ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                  ...input.writeIfProviderThreadOwner,
                  events,
                })
                .pipe(retryLockTimeout, Effect.mapError(mapWriteError));
              return ownerResult.storedEvents;
            }
            if (input.writeIfRunCurrent === undefined) {
              return yield* eventSink
                .write({
                  guardPendingUserInputCancellations: true,
                  ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                  events,
                })
                .pipe(retryLockTimeout, Effect.mapError(mapWriteError));
            }
            const result = yield* eventSink
              .writeIfRunCurrent({
                guardPendingUserInputCancellations: true,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                threadId: input.threadId,
                ...input.writeIfRunCurrent,
                events,
              })
              .pipe(retryLockTimeout, Effect.mapError(mapWriteError));
            return result.storedEvents;
          },
          (effect, input) =>
            effect.pipe(
              Effect.tap((storedEvents) =>
                Effect.gen(function* () {
                  const event = input.event;
                  if (
                    storedEvents.length === 0 ||
                    event.type !== "runtime_request.updated" ||
                    event.runtimeRequest.status !== "pending"
                  ) {
                    return;
                  }
                  const runtimeRequest = event.runtimeRequest;
                  const capability = runtimeRequest.responseCapability;
                  if (capability.type !== "live") return;
                  const autoDeclined = storedEvents.some(
                    (stored) =>
                      stored.event.type === "runtime-request.updated" &&
                      stored.event.payload.id === runtimeRequest.id &&
                      stored.event.payload.status === "resolved" &&
                      stored.event.payload.decision === "decline",
                  );
                  if (!autoDeclined) return;
                  const managerOpt = yield* Effect.serviceOption(
                    ProviderSessionManager.ProviderSessionManagerV2,
                  );
                  if (Option.isNone(managerOpt)) return;
                  const session = yield* managerOpt.value.get(capability.providerSessionId);
                  if (Option.isNone(session)) return;
                  yield* session.value
                    .respondToRuntimeRequest({
                      requestId: runtimeRequest.id,
                      decision: "decline",
                      ...(capability.supportsFeedback === true
                        ? { feedback: READ_ONLY_DECLINE_FEEDBACK }
                        : {}),
                    })
                    .pipe(
                      Effect.ignoreCause({ log: true }),
                      Effect.forkIn(scope, { startImmediately: true }),
                    );
                }).pipe(Effect.ignoreCause({ log: true })),
              ),
              Effect.tap((storedEvents) =>
                Effect.gen(function* () {
                  if (
                    storedEvents.length === 0 ||
                    input.event.type !== "turn.terminal" ||
                    input.event.status !== "failed" ||
                    input.event.failure.class !== "usage_limit"
                  )
                    return;
                  const instance = yield* instances.getInstance(input.providerInstanceId);
                  if (!instance?.snapshot.refreshUsage) return;
                  yield* instance.snapshot.refreshUsage.pipe(
                    Effect.ignoreCause({ log: true }),
                    Effect.forkIn(scope, { startImmediately: true }),
                  );
                }),
              ),
              Effect.flatMap((storedEvents) =>
                Effect.gen(function* () {
                  if (input.event.type !== "app_thread.created") return storedEvents;
                  const created = storedEvents.find(
                    (stored) => stored.event.type === "thread.created",
                  );
                  if (created?.event.type !== "thread.created") return storedEvents;
                  const child = created.event.payload;
                  if (child.worktreePath === null || child.branch === null) return storedEvents;
                  // Git renames before scanning committed threads. If that scan missed this
                  // creation, HEAD already has the new name, even if the parent moved away.
                  const branch = yield* git.resolveBranchName(child.worktreePath, "HEAD");
                  if (branch === null || branch === child.branch) return storedEvents;
                  const now = yield* DateTime.now;
                  const event = yield* makeDomainEvent(input, {
                    type: "thread.metadata-updated",
                    threadId: child.id,
                    payload: { ...child, branch, updatedAt: now },
                    occurredAt: now,
                  });
                  const synced = yield* eventSink.write({ events: [event] });
                  return [...storedEvents, ...synced];
                }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Native thread worktree branch recheck failed", {
                      threadId:
                        input.event.type === "app_thread.created"
                          ? input.event.appThread.id
                          : input.threadId,
                      cause,
                    }).pipe(Effect.as(storedEvents)),
                  ),
                ),
              ),
              // @effect-diagnostics-next-line flatMapConditionalToFilterOrFail:off - The predicate narrows the captured event for the subagent update.
              Effect.flatMap((storedEvents) =>
                storedEvents.length === 0 || input.event.type !== "subagent.updated"
                  ? Effect.succeed(storedEvents)
                  : syncSubagentThreadModel(input, input.event.subagent).pipe(
                      Effect.map((synced) => [...storedEvents, ...synced]),
                      Effect.mapError(
                        (cause) =>
                          new ProviderEventPublishError({
                            providerSessionId: input.providerSessionId,
                            eventCount: 1,
                            cause,
                          }),
                      ),
                    ),
              ),
              (effect) => {
                const event = input.event;
                if (event.type === "app_thread.created") {
                  return threadCommands.withLock(event.appThread.id, effect);
                }
                // Serialize the winner check and event append with manual responses.
                if (
                  event.type === "runtime_request.updated" &&
                  event.runtimeRequest.status === "resolved"
                ) {
                  return threadCommands.withLock(event.threadId ?? input.threadId, effect);
                }
                return effect;
              },
            ),
        ),
    });
  }),
);
