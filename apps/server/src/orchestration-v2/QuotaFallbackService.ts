import {
  CommandId,
  DEFAULT_QUOTA_COOLDOWN_MINUTES,
  formatQuotaFallbackModelThreadTag,
  hasReadOnlyThreadTag,
  isProviderAvailable,
  MessageId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  parseDelegatedAttachmentIdsThreadTags,
  parsePresetThreadTag,
  type ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  THREAD_TAG_QUOTA_FALLBACK,
  type ThreadId,
} from "@coop-code/contracts";
import * as KeyedLock from "@coop-code/shared/KeyedLock";
import { modelSupportsVisionInput } from "@coop-code/shared/visionOffload";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const EXPLICIT_QUOTA_PATTERN =
  /\b429\b|rate_limit_exceeded|insufficient_quota|quota_exceeded|rate[-_ ]limit|usage[-_ ]limit/i;
const NETWORK_OR_CODE_EXCLUSION_PATTERN =
  /\b(econnreset|econnrefused|enotfound|etimedout|ehostunreach|socket hang up|network error|syntaxerror|typeerror|referenceerror)\b/i;
const QUOTA_MODEL_TAG_PREFIX = "coop:quota-fallback-model:";
const MAX_HANDLED_RUN_KEYS = 4_096;

function addBoundedSet<T>(set: Set<T>, value: T, limit: number): void {
  if (set.has(value)) set.delete(value);
  set.add(value);
  while (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export interface QuotaFallbackServiceShape {
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  readonly isInstanceCoolingDown: (instanceId: ProviderInstanceId) => Effect.Effect<boolean>;
}

export class QuotaFallbackService extends Context.Service<
  QuotaFallbackService,
  QuotaFallbackServiceShape
>()("@coop-code/server/orchestration-v2/QuotaFallbackService") {}

export function isExplicitQuotaRateLimitFailure(
  failure: OrchestrationV2ProviderFailure | undefined,
  runStatus: OrchestrationV2Run["status"],
): boolean {
  if (runStatus !== "failed" || failure === undefined) return false;
  if (
    failure.class === "transport_error" ||
    failure.class === "validation_error" ||
    failure.class === "permission_error"
  ) {
    return false;
  }
  const combined = `${failure.code ?? ""} ${failure.message}`;
  if (NETWORK_OR_CODE_EXCLUSION_PATTERN.test(combined)) return false;
  if (failure.class === "usage_limit") return true;
  return EXPLICIT_QUOTA_PATTERN.test(combined);
}

export interface SelectCompatibleFallbackCandidateInput {
  readonly candidates: ReadonlyArray<ModelSelection>;
  readonly isCoolingDown: (instanceId: ProviderInstanceId) => boolean;
  readonly isCandidateAvailable?: (candidate: ModelSelection) => boolean;
  readonly requireVision?: boolean;
}

export function selectCompatibleFallbackCandidate(
  input: SelectCompatibleFallbackCandidateInput,
): ModelSelection | undefined {
  const eligible = input.candidates.filter(
    (candidate) =>
      !input.isCoolingDown(candidate.instanceId) &&
      (input.isCandidateAvailable === undefined || input.isCandidateAvailable(candidate)),
  );
  if (eligible.length === 0) return undefined;
  if (input.requireVision === true) {
    const visionCandidate = eligible.find((candidate) =>
      modelSupportsVisionInput({
        model: candidate.model,
        providerInstanceId: candidate.instanceId,
      }),
    );
    if (visionCandidate !== undefined) return visionCandidate;
  }
  return eligible[0];
}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const contextHandoffService = yield* ContextHandoffService.ContextHandoffServiceV2;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const projects = yield* ProjectService.ProjectService;
  const git = yield* GitVcsDriver.GitVcsDriver;

  const cooldownUntilMs = new Map<ProviderInstanceId, number>();
  const handledRunKeys = new Set<string>();
  const pruneExpiredCooldowns = (nowMs: number) => {
    for (const [id, untilMs] of cooldownUntilMs) {
      if (untilMs <= nowMs) cooldownUntilMs.delete(id);
    }
  };

  const captureDiskSnapshot = Effect.fnUntraced(function* (cwd: string) {
    const [statusOut, diffStatOut] = yield* Effect.all([
      git
        .execute({
          operation: "quotaFallback.status",
          cwd,
          args: ["status", "--short"],
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.map((res) => (Number(res.exitCode) === 0 ? res.stdout.trim() : "")),
          Effect.catchCause(() => Effect.succeed("")),
        ),
      git
        .execute({
          operation: "quotaFallback.diffStat",
          cwd,
          args: ["diff", "--stat"],
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.map((res) => (Number(res.exitCode) === 0 ? res.stdout.trim() : "")),
          Effect.catchCause(() => Effect.succeed("")),
        ),
    ]);
    const parts: Array<string> = [];
    if (statusOut) parts.push(`git status --short:\n${statusOut}`);
    if (diffStatOut) parts.push(`git diff --stat:\n${diffStatOut}`);
    return parts.length === 0 ? "" : `## Disk Workspace Snapshot\n\n${parts.join("\n\n")}`;
  });

  const handle: QuotaFallbackServiceShape["handle"] = Effect.fnUntraced(
    function* (event: OrchestrationV2DomainEvent) {
      if (event.type !== "run.updated" || event.payload.status !== "failed") return;
      const failedRun = event.payload;
      const runKey = `${event.threadId}:${failedRun.id}`;
      if (handledRunKeys.has(runKey)) return;

      const thread = yield* projections.getThread(event.threadId);
      if (
        thread.lineage.relationshipToParent !== "subagent" ||
        thread.lineage.parentThreadId === null ||
        thread.archivedAt !== null ||
        thread.deletedAt !== null
      ) {
        return;
      }

      const errorRecords = yield* projections.getThreadRecords(event.threadId, ["turnItems"], {
        turnItemTypes: ["error"],
        turnItemRunIds: [failedRun.id],
      });
      const errorItem = errorRecords.turnItems
        .filter((item) => item.runId === failedRun.id && item.type === "error")
        .at(-1);
      const failure = errorItem?.type === "error" ? errorItem.failure : undefined;
      if (!isExplicitQuotaRateLimitFailure(failure, failedRun.status)) return;

      addBoundedSet(handledRunKeys, runKey, MAX_HANDLED_RUN_KEYS);
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      pruneExpiredCooldowns(nowMs);
      const settings = yield* settingsService.getSettings;
      const cooldownMinutes = Math.max(
        1,
        settings.quotaCooldownMinutes ?? DEFAULT_QUOTA_COOLDOWN_MINUTES,
      );
      cooldownUntilMs.set(failedRun.providerInstanceId, nowMs + cooldownMinutes * 60_000);

      const presetId = parsePresetThreadTag(thread.tags);
      const preset =
        presetId === undefined
          ? undefined
          : (settings.agentPresets ?? []).find((candidate) => candidate.id === presetId);
      const chain: ReadonlyArray<ModelSelection> =
        preset?.fallbackChain ?? settings.fallbackChain ?? [];
      if (chain.length === 0) return;

      const providers = yield* providerRegistry.getProviders;
      const requireVision = parseDelegatedAttachmentIdsThreadTags(thread.tags).length > 0;
      const nextSelection = selectCompatibleFallbackCandidate({
        candidates: chain,
        isCoolingDown: (instanceId) => (cooldownUntilMs.get(instanceId) ?? 0) > nowMs,
        requireVision,
        isCandidateAvailable: (candidate) => {
          const provider = providers.find((entry) => entry.instanceId === candidate.instanceId);
          if (provider === undefined || !provider.enabled || !isProviderAvailable(provider)) {
            return false;
          }
          const projectOverride =
            settings.projectSettingsOverrides?.[thread.projectId]?.providerInstances?.[
              candidate.instanceId
            ]?.enabled;
          if (projectOverride !== undefined) return projectOverride;
          return settings.providerInstances !== undefined &&
            Object.hasOwn(settings.providerInstances, candidate.instanceId)
            ? resolveProjectProviderInstanceEnabled(
                settings,
                thread.projectId,
                candidate.instanceId,
              )
            : true;
        },
      });
      // Exhausted fallback chain: preserve the thread's original limited state.
      if (nextSelection === undefined) return;

      const projection = yield* projections.getThreadRecords(event.threadId, [
        "runs",
        "providerThreads",
        "turnItems",
      ]);
      const providerThreadId =
        failedRun.providerThreadId ??
        thread.activeProviderThreadId ??
        projection.providerThreads[0]?.id;
      const summaryText =
        providerThreadId === undefined
          ? ""
          : (yield* contextHandoffService.prepareProviderHandoff({
              threadId: thread.id,
              targetRunId: failedRun.id,
              transferId: null,
              fromProviderThreadIds: [providerThreadId],
              toProviderThreadId: providerThreadId,
              fromProviderInstanceId: failedRun.providerInstanceId,
              toProviderInstanceId: nextSelection.instanceId,
              coveredRunOrdinals: { from: 1, to: failedRun.ordinal },
              strategy: "full_thread_summary",
              runs: projection.runs,
              items: projection.turnItems,
              createdAt: now,
            })).summaryText;

      let diskSnapshot = "";
      if (!hasReadOnlyThreadTag(thread.tags)) {
        const cwd =
          thread.worktreePath ??
          (yield* projects.getById(thread.projectId).pipe(
            Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot),
            Effect.catchCause(() => Effect.undefined),
          ));
        if (cwd !== undefined) {
          diskSnapshot = yield* captureDiskSnapshot(cwd);
        }
      }

      yield* orchestrator.dispatch({
        type: "provider.switch",
        commandId: CommandId.make(`quota-fallback:switch:${runKey}`),
        threadId: thread.id,
        modelSelection: nextSelection,
      });

      for (const [idx, oldTag] of (thread.tags ?? [])
        .filter((tag) => tag.startsWith(QUOTA_MODEL_TAG_PREFIX))
        .entries()) {
        yield* orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make(`quota-fallback:untag:${idx}:${runKey}`),
          threadId: thread.id,
          tag: oldTag,
          tagged: false,
        });
      }
      const fallbackModelLabel = `${nextSelection.instanceId}/${nextSelection.model}`.slice(0, 38);
      yield* orchestrator.dispatch({
        type: "thread.tag.set",
        commandId: CommandId.make(`quota-fallback:tag:${runKey}`),
        threadId: thread.id,
        tag: THREAD_TAG_QUOTA_FALLBACK,
        tagged: true,
      });
      yield* orchestrator.dispatch({
        type: "thread.tag.set",
        commandId: CommandId.make(`quota-fallback:model-tag:${runKey}`),
        threadId: thread.id,
        tag: formatQuotaFallbackModelThreadTag(fallbackModelLabel),
        tagged: true,
      });

      const continuationSections = [
        summaryText,
        diskSnapshot,
        "Continue the delegated task seamlessly from the progress and current workspace state above without redoing completed edits.",
      ].filter((section) => section.trim().length > 0);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`quota-fallback:resume:${runKey}`),
        messageId: MessageId.make(`message:quota-fallback:${runKey}`),
        threadId: thread.id,
        modelSelection: nextSelection,
        usageLimitContinuationOfRunId: failedRun.id,
        text: continuationSections.join("\n\n"),
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
      });
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.quota-fallback.failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const start: QuotaFallbackServiceShape["start"] = Effect.fn("QuotaFallbackService.start")(
    function* () {
      const threadLocks = yield* KeyedLock.makeRunner<ThreadId>();
      yield* forkParked(
        Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
          event.type === "run.updated" && event.payload.status === "failed"
            ? threadLocks.run(event.threadId, handle(event))
            : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.quota-fallback.stream-failed", { cause }),
          ),
        ),
      );
    },
  );

  const isInstanceCoolingDown: QuotaFallbackServiceShape["isInstanceCoolingDown"] = Effect.fn(
    "QuotaFallbackService.isInstanceCoolingDown",
  )((instanceId) =>
    DateTime.now.pipe(
      Effect.map((now) => {
        const nowMs = DateTime.toEpochMillis(now);
        pruneExpiredCooldowns(nowMs);
        return (cooldownUntilMs.get(instanceId) ?? 0) > nowMs;
      }),
    ),
  );

  return QuotaFallbackService.of({
    start,
    handle,
    isInstanceCoolingDown,
  });
});

export const layer: Layer.Layer<
  QuotaFallbackService,
  never,
  | Orchestrator.OrchestratorV2
  | ProjectionStore.ProjectionStoreV2
  | ContextHandoffService.ContextHandoffServiceV2
  | ServerSettings.ServerSettingsService
  | ProviderRegistry.ProviderRegistry
  | ProjectService.ProjectService
  | GitVcsDriver.GitVcsDriver
> = Layer.effect(QuotaFallbackService, make);
