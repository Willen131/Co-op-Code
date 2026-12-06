import {
  hasQuotaFallbackThreadTag,
  isOrchestrationV2WorkActive,
  parseQuotaFallbackModelThreadTag,
  parseRelayIndexThreadTag,
  parseRelayRootThreadTag,
  type EnvironmentId,
  type MessageId,
  type NodeId,
  type OrchestrationV2PlanStep,
  type OrchestrationV2RunStatus,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItemStatus,
  type RunId,
  type ThreadId,
} from "@coop-code/contracts";
import type { ToolCallVisibility } from "@coop-code/contracts/settings";
import { commandIndicatesFailure } from "@coop-code/shared/toolOutput";
import { useCallback, useMemo } from "react";
import type { TaskProgressDeferredWork } from "./useTaskProgressWorkHistory";
import * as DateTime from "effect/DateTime";
import type { ThreadPendingApproval } from "@coop-code/client-runtime/state/thread-requests";
import type {
  ThreadStructure,
  ThreadStructureTurnItem,
} from "@coop-code/client-runtime/state/models";
import { workEntryHiddenByToolCallVisibility } from "@coop-code/client-runtime/work-log/presentation";
import type { TaskPlanItem, TaskPlanState, TaskStepStatus } from "./taskPlan.types";

export type { TaskPlanItem, TaskPlanState, TaskStepStatus } from "./taskPlan.types";

const PLAN_MANAGEMENT_TOOLS = new Set([
  "todowrite",
  "taskcreate",
  "taskupdate",
  "tasklist",
  "update_plan",
  "task_plan",
]);

const SUMMARY_TAIL_STEP_RE =
  /(汇报|总结|汇总|结论|报告|分析结果|整理结果|输出结果|回复|回答|复盘|说明|反馈)|\b(summar(?:y|ize|ise)|report|conclud(?:e|ing)|conclusion|present|respond|response|answer|final(?:ize|ise)?|analysis\s+results?|wrap[\s-]?up)\b/i;

function canonicalToolName(toolName: string | null | undefined): string | null {
  if (!toolName) return null;
  const trimmed = toolName.trim().toLowerCase();
  if (!trimmed) return null;
  return trimmed.split(/[/:.]|__/).at(-1) ?? null;
}

export function isPlanManagementTool(toolName: string | null | undefined): boolean {
  const canonical = canonicalToolName(toolName);
  return canonical !== null && PLAN_MANAGEMENT_TOOLS.has(canonical);
}

function isDelegateFallbackTool(toolName: string | null | undefined): boolean {
  const canonical = canonicalToolName(toolName);
  return canonical === "api_delegate" || canonical === "expert_api_activity";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return readString(value);
}

function normalizeOptionalStepStatus(raw: unknown): TaskStepStatus | undefined {
  const value = readString(raw)?.toLowerCase();
  if (!value) return undefined;
  if (value === "completed" || value === "done" || value === "finished") return "completed";
  if (
    value === "in_progress" ||
    value === "in-progress" ||
    value === "running" ||
    value === "active" ||
    value === "working" ||
    value === "waiting" ||
    value === "preparing" ||
    value === "starting"
  ) {
    return "in_progress";
  }
  if (
    value === "failed" ||
    value === "error" ||
    value === "cancelled" ||
    value === "canceled" ||
    value === "interrupted"
  ) {
    return "failed";
  }
  if (value === "pending" || value === "todo" || value === "queued" || value === "not_started") {
    return "pending";
  }
  return undefined;
}

function normalizeStepStatus(raw: unknown): TaskStepStatus {
  return normalizeOptionalStepStatus(raw) ?? "pending";
}

function applySequentialCompensation(
  steps: TaskPlanItem[],
  previousStatuses: ReadonlyMap<string, TaskStepStatus>,
  explicitInProgressCount: number,
): void {
  if (explicitInProgressCount !== 1) return;
  let newlyActiveIndex = -1;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.status === "in_progress" && previousStatuses.get(step.id) !== "in_progress") {
      newlyActiveIndex = i;
    }
  }
  if (newlyActiveIndex <= 0) return;
  for (let i = 0; i < newlyActiveIndex; i++) {
    const prev = steps[i]!;
    if (prev.status === "in_progress") {
      steps[i] = { ...prev, status: "completed" };
    }
  }
}

function applyCompletionCloseout(
  steps: TaskPlanItem[],
  runStatus: TaskProgressStatus | null | undefined,
  isStreaming: boolean,
  hasFinalAssistantText: boolean,
): TaskPlanItem[] {
  if (runStatus !== "completed" || isStreaming || steps.length === 0) return steps;
  const closed = steps.map((step) =>
    step.status === "in_progress" ? { ...step, status: "completed" as const } : step,
  );
  if (!hasFinalAssistantText) return closed;
  let pendingCount = 0;
  let pendingIndex = -1;
  for (let i = 0; i < closed.length; i++) {
    if (closed[i]!.status === "pending") {
      pendingCount++;
      pendingIndex = i;
    }
  }
  if (pendingCount === 1 && pendingIndex === closed.length - 1) {
    const tail = closed[pendingIndex]!;
    if (SUMMARY_TAIL_STEP_RE.test(tail.title)) {
      closed[pendingIndex] = { ...tail, status: "completed" };
    }
  }
  return closed;
}

function planStepsFromOrchestration(steps: readonly OrchestrationV2PlanStep[]): TaskPlanItem[] {
  return steps.map((step) => ({
    id: step.id,
    title: step.text,
    status: normalizeStepStatus(step.status),
  }));
}

function planItemsToOrchestrationSteps(steps: readonly TaskPlanItem[]): OrchestrationV2PlanStep[] {
  return steps.map((step) => ({
    id: step.id,
    text: step.title,
    status:
      step.status === "completed"
        ? "completed"
        : step.status === "in_progress"
          ? "running"
          : "pending",
  }));
}

function parsePlanList(
  entries: readonly unknown[],
  titleKeys: readonly string[],
): { steps: TaskPlanItem[]; explicitInProgress: number } {
  const steps: TaskPlanItem[] = [];
  let explicitInProgress = 0;
  for (let idx = 0; idx < entries.length; idx++) {
    const obj = asRecord(entries[idx]);
    if (!obj) continue;
    let title: string | undefined;
    for (const key of titleKeys) {
      title = readString(obj[key]);
      if (title) break;
    }
    if (!title) continue;
    const status = normalizeStepStatus(obj.status);
    if (status === "in_progress") explicitInProgress++;
    const detail = readString(obj.detail) ?? readString(obj.description);
    const activeForm = readString(obj.activeForm);
    steps.push({
      id: readId(obj.id) ?? String(idx + 1),
      title,
      status,
      ...(detail ? { detail } : {}),
      ...(activeForm ? { activeForm } : {}),
    });
  }
  return { steps, explicitInProgress };
}

type DynamicToolTurnItem = Extract<ThreadStructureTurnItem, { type: "dynamic_tool" }>;

function mergeTaskPlanSteps(
  existing: readonly TaskPlanItem[],
  entries: readonly unknown[],
): { steps: TaskPlanItem[]; explicitInProgress: number } {
  const steps = [...existing];
  let explicitInProgress = 0;
  for (let idx = 0; idx < entries.length; idx++) {
    const obj = asRecord(entries[idx]);
    if (!obj) continue;
    const id = readId(obj.id) ?? String(idx + 1);
    const title =
      readString(obj.title) ??
      readString(obj.text) ??
      readString(obj.content) ??
      readString(obj.step);
    const detail = readString(obj.detail) ?? readString(obj.description);
    const activeForm = readString(obj.activeForm);
    const status = normalizeOptionalStepStatus(obj.status);
    if (status === "in_progress") explicitInProgress++;
    const existingIndex = steps.findIndex((step) => step.id === id);
    if (existingIndex >= 0) {
      const current = steps[existingIndex]!;
      steps[existingIndex] = {
        ...current,
        ...(title ? { title } : {}),
        ...(detail ? { detail } : {}),
        ...(activeForm ? { activeForm } : {}),
        ...(status ? { status } : {}),
      };
    } else if (title) {
      steps.push({
        id,
        title,
        status: status ?? "pending",
        ...(detail ? { detail } : {}),
        ...(activeForm ? { activeForm } : {}),
      });
    }
  }
  return { steps, explicitInProgress };
}

function delegateFallbackSteps(items: readonly DynamicToolTurnItem[]): TaskPlanItem[] {
  return items.map((item, idx) => {
    const record = asRecord(item.input);
    const title =
      readString(record?.display_title) ??
      readString(record?.displayTitle) ??
      readString(item.expertTitle) ??
      readString(record?.title) ??
      readString(item.title) ??
      item.toolName ??
      `Step ${idx + 1}`;
    const status: TaskStepStatus =
      item.status === "completed"
        ? "completed"
        : item.status === "failed" || item.status === "cancelled" || item.status === "interrupted"
          ? "failed"
          : isTaskInProgress(item.status)
            ? "in_progress"
            : "pending";
    return { id: item.id, title, status };
  });
}

function applyPlanToolItem(
  item: DynamicToolTurnItem,
  state: { steps: TaskPlanItem[]; nextTaskCreateId: number },
): boolean {
  const canonical = canonicalToolName(item.toolName);
  const record = asRecord(item.input);
  if (!canonical || !record) return false;
  const prevStatuses = new Map(state.steps.map((step) => [step.id, step.status]));
  if (canonical === "task_plan" && Array.isArray(record.steps)) {
    const mode = readString(record.mode)?.toLowerCase();
    const parsed =
      mode === "merge" && state.steps.length > 0
        ? mergeTaskPlanSteps(state.steps, record.steps)
        : parsePlanList(record.steps, ["title", "text", "content", "step"]);
    state.steps = parsed.steps;
    applySequentialCompensation(state.steps, prevStatuses, parsed.explicitInProgress);
    return true;
  }
  if (canonical === "todowrite" && Array.isArray(record.todos)) {
    const parsed = parsePlanList(record.todos, ["content", "title", "text"]);
    state.steps = parsed.steps;
    applySequentialCompensation(state.steps, prevStatuses, parsed.explicitInProgress);
    return true;
  }
  if (canonical === "update_plan" && Array.isArray(record.plan)) {
    const parsed = parsePlanList(record.plan, ["step", "title", "text"]);
    state.steps = parsed.steps;
    applySequentialCompensation(state.steps, prevStatuses, parsed.explicitInProgress);
    return true;
  }
  if (canonical === "taskcreate") {
    const outputRecord = asRecord(item.output);
    const id =
      readId(record.id) ??
      readId(record.taskId) ??
      readId(outputRecord?.id) ??
      readId(outputRecord?.taskId) ??
      String(state.nextTaskCreateId);
    state.nextTaskCreateId++;
    const title =
      readString(record.subject) ??
      readString(record.title) ??
      readString(record.content) ??
      readString(record.description);
    if (!title) return false;
    const rawDetail = readString(record.description) ?? readString(record.detail);
    const detail = rawDetail && rawDetail !== title ? rawDetail : undefined;
    const activeForm = readString(record.activeForm);
    const status = normalizeStepStatus(record.status);
    state.steps = [
      ...state.steps,
      {
        id,
        title,
        status,
        ...(detail ? { detail } : {}),
        ...(activeForm ? { activeForm } : {}),
      },
    ];
    applySequentialCompensation(state.steps, prevStatuses, status === "in_progress" ? 1 : 0);
    return true;
  }
  if (canonical === "taskupdate") {
    const rawId = readId(record.taskId) ?? readId(record.id);
    if (!rawId) return false;
    const normalizedId = rawId.startsWith("#") ? rawId.slice(1) : rawId;
    const index = state.steps.findIndex((step) => step.id === rawId || step.id === normalizedId);
    if (readString(record.status)?.toLowerCase() === "deleted") {
      if (index >= 0) state.steps = state.steps.filter((_, i) => i !== index);
      return true;
    }
    if (index < 0) return false;
    const explicitStatus = normalizeOptionalStepStatus(record.status);
    const title = readString(record.subject) ?? readString(record.title);
    const detail = readString(record.description) ?? readString(record.detail);
    const activeForm = readString(record.activeForm);
    state.steps = state.steps.map((step, i) =>
      i === index
        ? {
            ...step,
            ...(title ? { title } : {}),
            ...(detail ? { detail } : {}),
            ...(activeForm ? { activeForm } : {}),
            ...(explicitStatus ? { status: explicitStatus } : {}),
          }
        : step,
    );
    applySequentialCompensation(
      state.steps,
      prevStatuses,
      explicitStatus === "in_progress" ? 1 : 0,
    );
    return true;
  }
  return false;
}

export interface DeriveTaskPlanStateInput {
  readonly turnItems?: readonly ThreadStructureTurnItem[];
  readonly planSteps?: readonly OrchestrationV2PlanStep[];
  readonly runStatus?: TaskProgressStatus | null;
  readonly isStreaming?: boolean;
  readonly hasFinalAssistantText?: boolean;
  readonly updatedAt?: number;
}

function turnItemTimestamp(item: ThreadStructureTurnItem): number {
  if (item.startedAt) return DateTime.toEpochMillis(item.startedAt);
  if ("updatedAt" in item && item.updatedAt) return DateTime.toEpochMillis(item.updatedAt);
  return 0;
}

function assistantItemHasFinalText(
  item: Extract<ThreadStructureTurnItem, { type: "assistant_message" }>,
): boolean {
  if (item.streaming) return false;
  if ("text" in item && typeof item.text === "string") {
    return item.text.trim().length > 0 || item.textOmitted === true;
  }
  return item.textOmitted === true || item.status === "completed";
}

export function deriveTaskPlanState(input: DeriveTaskPlanStateInput): TaskPlanState {
  const sortedItems = input.turnItems
    ? input.turnItems.toSorted((a, b) => {
        const aTime = turnItemTimestamp(a);
        const bTime = turnItemTimestamp(b);
        return aTime - bTime || a.ordinal - b.ordinal;
      })
    : [];
  const state = { steps: [] as TaskPlanItem[], nextTaskCreateId: 1 };
  let hasExplicitPlan = false;
  let latestUpdatedAt = input.updatedAt;
  let inferredStreaming = false;
  let inferredAssistantText = false;
  const delegateItems: DynamicToolTurnItem[] = [];

  for (const item of sortedItems) {
    if (item.type === "assistant_message") {
      if (item.streaming) inferredStreaming = true;
      else if (assistantItemHasFinalText(item)) {
        inferredAssistantText = true;
      }
      continue;
    }
    if (item.type === "reasoning" || item.type === "proposed_plan") {
      if (item.streaming) inferredStreaming = true;
      continue;
    }
    if (item.type === "todo_list") {
      if (input.planSteps === undefined) {
        state.steps = planStepsFromOrchestration(item.steps);
        if (state.steps.length > 0) hasExplicitPlan = true;
        latestUpdatedAt = Math.max(
          latestUpdatedAt ?? -Infinity,
          DateTime.toEpochMillis(item.updatedAt),
        );
      }
      continue;
    }
    if (item.type === "dynamic_tool") {
      if (isPlanManagementTool(item.toolName)) {
        if (applyPlanToolItem(item, state)) {
          hasExplicitPlan = true;
          latestUpdatedAt = Math.max(
            latestUpdatedAt ?? -Infinity,
            DateTime.toEpochMillis(item.updatedAt),
          );
        }
        continue;
      }
      if (isDelegateFallbackTool(item.toolName)) {
        delegateItems.push(item);
      }
    }
  }

  if (!hasExplicitPlan && input.planSteps && input.planSteps.length > 0) {
    state.steps = planStepsFromOrchestration(input.planSteps);
    hasExplicitPlan = true;
  }
  if (!hasExplicitPlan && delegateItems.length >= 2) {
    state.steps = delegateFallbackSteps(delegateItems);
    for (const item of delegateItems) {
      latestUpdatedAt = Math.max(
        latestUpdatedAt ?? -Infinity,
        DateTime.toEpochMillis(item.updatedAt),
      );
    }
  }

  const finalSteps = applyCompletionCloseout(
    state.steps,
    input.runStatus,
    input.isStreaming ?? inferredStreaming,
    input.hasFinalAssistantText ?? inferredAssistantText,
  );
  return {
    steps: finalSteps,
    ...(latestUpdatedAt !== undefined && Number.isFinite(latestUpdatedAt)
      ? { updatedAt: latestUpdatedAt }
      : {}),
  };
}

export type TaskProgressStatus = OrchestrationV2RunStatus | OrchestrationV2TurnItemStatus;

export function isTaskInProgress(status: TaskProgressStatus): boolean {
  return (
    status === "preparing" ||
    status === "starting" ||
    status === "queued" ||
    isOrchestrationV2WorkActive(status)
  );
}

export type Activity = Extract<
  ThreadStructureTurnItem,
  {
    type:
      | "command_execution"
      | "file_change"
      | "file_search"
      | "web_search"
      | "dynamic_tool"
      | "subagent"
      | "compaction";
  }
>;

export function taskActivityStatus(item: Activity, stepStatus?: TaskProgressStatus) {
  if (
    stepStatus !== undefined &&
    stepStatus !== "running" &&
    stepStatus !== "waiting" &&
    isTaskInProgress(item.status)
  ) {
    // A step can finish before its tool reports an outcome.
    return null;
  }
  return item.type === "command_execution" &&
    item.status === "completed" &&
    commandIndicatesFailure(item)
    ? "failed"
    : item.status;
}

export interface TaskProgress {
  readonly deferredWork?: TaskProgressDeferredWork;
  readonly previousPlan?: boolean;
  readonly phase?: "reasoning" | "assistant_message" | "waiting";
  readonly activity: Activity | null;
  readonly approvalDetail: string | null;
  readonly status: TaskProgressStatus | null;
  readonly waitingForApproval: boolean;
  readonly steps: readonly OrchestrationV2PlanStep[];
  readonly plan?: TaskPlanState;
  readonly planSteps?: readonly TaskPlanItem[];
  readonly stepActivities: ReadonlyMap<string, readonly Activity[]>;
  readonly subagents: readonly OrchestrationV2Subagent[];
  readonly experts: ReadonlyArray<{
    readonly id: string;
    readonly title: string | null;
    readonly model?: string;
    readonly status: OrchestrationV2TurnItemStatus;
    readonly activity: string | null;
  }>;
}

type Todo = Extract<ThreadStructureTurnItem, { type: "todo_list" }>;
type Plan = Extract<ThreadStructure["plans"][number], { kind: "todo_list" }>;
type Node = ThreadStructure["nodes"][number];
type Run = Pick<
  ThreadStructure["runs"][number],
  | "id"
  | "userMessageId"
  | "status"
  | "completedAt"
  | "manualContinuationOfRunId"
  | "usageLimitContinuationOfRunId"
  | "restartContinuationOfRunId"
  | "delegatedCompletion"
  | "freshContext"
>;
type ProgressSource = Pick<ThreadStructure, "plans" | "turnItems" | "nodes" | "subagents"> & {
  readonly runs: readonly Run[];
  readonly messages?: ThreadStructure["messages"] | undefined;
};
interface RunWork {
  deferredWork?: { threadId: ThreadId; anchors: { id: string; cursor: string; ordinal: number }[] };
  phase?: "reasoning" | "assistant_message";
  streaming: boolean;
  hasFinalAssistantText: boolean;
  readonly plans: Plan[];
  readonly snapshots: Todo[];
  readonly planToolItems: DynamicToolTurnItem[];
  readonly delegateItems: DynamicToolTurnItem[];
  readonly activities: Activity[];
  readonly experts: TaskProgress["experts"][number][];
  readonly subagents: OrchestrationV2Subagent[];
}

function isActivity(item: ThreadStructureTurnItem): item is Activity {
  return (
    !item.toolNonExecutionKind &&
    item.status !== "idle" &&
    (item.type === "command_execution" ||
      item.type === "file_change" ||
      item.type === "file_search" ||
      item.type === "web_search" ||
      item.type === "dynamic_tool" ||
      item.type === "subagent" ||
      item.type === "compaction")
  );
}

function visibleActivity(item: Activity, visibility: ToolCallVisibility) {
  if (visibility === "zen") return false;
  if (visibility === "showAll") return true;
  return !workEntryHiddenByToolCallVisibility(
    {
      id: item.id,
      createdAt: "",
      tone: "tool",
      label: item.title ?? "",
      itemType: item.type,
      structuredPayload: item,
      ...(item.status === "completed" ? { toolLifecycleStatus: "completed" } : {}),
    },
    visibility,
  );
}

function currentRunActivity(items: readonly Activity[]) {
  let latest: Activity | null = null;
  let highestPriority = -1;
  for (const item of items) {
    const priority = item.status === "running" ? 2 : isTaskInProgress(item.status) ? 1 : 0;
    if (
      priority < highestPriority ||
      (latest &&
        priority === highestPriority &&
        DateTime.toEpochMillis(item.updatedAt) < DateTime.toEpochMillis(latest.updatedAt))
    )
      continue;
    latest = item;
    highestPriority = priority;
  }
  return latest;
}

interface Snapshot {
  readonly planId: Plan["id"];
  readonly superseded: boolean;
  readonly row?: Todo;
  readonly plan?: Plan;
  readonly nodeId: NodeId | null;
  readonly steps: readonly OrchestrationV2PlanStep[];
  readonly at: number;
}

function planSnapshots(work: RunWork) {
  const plans = new Map(work.plans.map((plan) => [plan.id, plan]));
  const rows = work.snapshots.toSorted(
    (a, b) =>
      DateTime.toEpochMillis(a.updatedAt) - DateTime.toEpochMillis(b.updatedAt) ||
      a.ordinal - b.ordinal,
  );
  const latestRows = new Map(rows.map((row) => [row.planId, row]));
  const snapshots: Snapshot[] = rows.map((row) => {
    const plan = plans.get(row.planId);
    const matches =
      plan &&
      latestRows.get(row.planId) === row &&
      plan.nodeId === row.nodeId &&
      plan.steps.length === row.steps.length &&
      plan.steps.every(
        (step, i) =>
          step.id === row.steps[i]?.id &&
          step.status === row.steps[i]?.status &&
          step.text === row.steps[i]?.text,
      );
    if (matches) plans.delete(plan.id);
    return {
      planId: row.planId,
      superseded: plan?.status === "superseded",
      row,
      ...(matches ? { plan } : {}),
      steps: matches ? plan.steps : row.steps,
      nodeId: row.nodeId,
      at: DateTime.toEpochMillis(row.updatedAt),
    };
  });
  if (!plans.size) return snapshots;
  for (const plan of plans.values()) {
    // A newer plan event may arrive before its turn item. Only explicit anchors date those steps.
    const previous = latestRows.get(plan.id);
    let at = previous ? DateTime.toEpochMillis(previous.updatedAt) : -Infinity;
    for (const step of plan.steps) {
      if (step.status !== "pending" && step.durationAnchorAt) {
        at = Math.max(at, Date.parse(step.durationAnchorAt) + (step.durationMs ?? 0));
      }
    }
    snapshots.push({
      plan,
      planId: plan.id,
      superseded: plan.status === "superseded",
      steps: plan.steps,
      nodeId: plan.nodeId,
      at,
    });
  }
  return snapshots.sort((a, b) => a.at - b.at);
}

function executionScope(
  nodeId: NodeId | null,
  nodes: ReadonlyMap<NodeId, Node>,
  runId: RunId | null,
  historyScope?: NodeId,
) {
  if (nodeId === null) return null;
  const node = nodes.get(nodeId);
  if (!node) return historyScope ?? nodeId;
  if (node.runId !== runId) return null;
  return node.kind === "todo_list" || node.kind === "tool_call"
    ? (node.parentNodeId ?? nodeId)
    : nodeId;
}

type ProviderOrigin = {
  readonly providerTurnId?: Node["providerTurnId"] | undefined;
  readonly providerThreadId?: Node["providerThreadId"] | undefined;
};

function compatibleOrigins(a?: ProviderOrigin, b?: ProviderOrigin) {
  return (
    !(a?.providerTurnId && b?.providerTurnId && a.providerTurnId !== b.providerTurnId) &&
    !(a?.providerThreadId && b?.providerThreadId && a.providerThreadId !== b.providerThreadId)
  );
}

function verifiedOrigin(item?: ProviderOrigin, node?: Node): ProviderOrigin | null {
  if (!compatibleOrigins(item, node)) return null;
  return {
    providerTurnId: item?.providerTurnId ?? node?.providerTurnId,
    providerThreadId: item?.providerThreadId ?? node?.providerThreadId,
  };
}

interface StepWindow {
  readonly snapshot: Snapshot;
  readonly origin: ProviderOrigin;
  readonly stepId: string | null;
}

function stepRecords(
  work: RunWork,
  snapshots: readonly Snapshot[],
  current: Snapshot,
  nodes: ReadonlyMap<NodeId, Node>,
  runId: RunId | null,
  runEnd: number | null,
) {
  const records = new Map<string, Activity[]>();
  const scopeFor = (s: Snapshot) =>
    executionScope(s.nodeId, nodes, runId, s.row?.historyExecutionScopeId);
  const scope = scopeFor(current);
  const nodeFor = (id: NodeId | null) => (id === null ? undefined : nodes.get(id));
  const currentOrigin = verifiedOrigin(current.row, nodeFor(current.nodeId));
  if (!currentOrigin) return records;
  const steps = new Map(current.steps.map((step) => [step.id, step.text]));
  const snapshotByRow = new Map<Todo["id"], Snapshot>();
  const planByNode = new Map<NodeId, Plan["id"] | null>();
  const nextByPlan = new Map<Plan["id"], Snapshot>();
  const edges: { at: number; opens: boolean; window: StepWindow }[] = [];
  for (let i = snapshots.length - 1; i >= 0; i--) {
    const snapshot = snapshots[i]!;
    const { planId, nodeId, row } = snapshot;
    if (row) snapshotByRow.set(row.id, snapshot);
    if (nodeId) {
      const held = planByNode.get(nodeId);
      planByNode.set(nodeId, held === undefined || held === planId ? planId : null);
    }
    if (scope === null ? current.planId !== planId : scopeFor(snapshot) !== scope) continue;
    const origin = verifiedOrigin(row, nodeFor(nodeId));
    if (!origin || !compatibleOrigins(currentOrigin, origin)) continue;
    const next = nextByPlan.get(planId);
    nextByPlan.set(planId, snapshot);
    const until = Math.min(next?.at ?? Infinity, runEnd ?? Infinity);
    for (const step of snapshot.steps) {
      const anchor = step.durationAnchorAt ? Date.parse(step.durationAnchorAt) : undefined;
      let start: number;
      let end: number;
      let known = true;
      if (step.status === "completed" && anchor !== undefined) {
        start = anchor;
        end = Math.min(anchor + (step.durationMs ?? 0), until);
      } else if (step.status === "running" && snapshot.plan?.status !== "completed") {
        start = anchor ?? (row ? snapshot.at : -Infinity);
        end = until;
        // A missing start or terminal boundary can exclude a competing plan but cannot identify its work.
        known =
          Number.isFinite(start) &&
          (next !== undefined || (!snapshot.superseded && runEnd !== null));
      } else continue;
      if (end < start) continue;
      const window = {
        snapshot,
        origin,
        stepId: known && steps.get(step.id) === step.text ? step.id : null,
      };
      edges.push({ at: start, opens: true, window }, { at: end, opens: false, window });
    }
  }
  if (!edges.length) return records;
  edges.sort((a, b) => a.at - b.at);
  const activities = work.activities
    .flatMap((item) =>
      item.startedAt ? [{ item, at: DateTime.toEpochMillis(item.startedAt) }] : [],
    )
    .sort((a, b) => a.at - b.at || a.item.ordinal - b.item.ordinal);
  const active = new Map<string | null, Set<StepWindow>>();
  let competing = 0;
  let edgeIndex = 0;
  let boundary = -Infinity;
  let planBoundary = -Infinity;
  for (const { item, at } of activities) {
    while (edgeIndex < edges.length && edges[edgeIndex]!.at <= at) {
      const edge = edges[edgeIndex++]!;
      boundary = edge.at;
      const { snapshot, stepId } = edge.window;
      if (snapshot.planId !== current.planId) {
        competing += edge.opens ? 1 : -1;
      } else {
        planBoundary = edge.at;
        const group = active.get(stepId);
        if (edge.opens) {
          if (group) group.add(edge.window);
          else active.set(stepId, new Set([edge.window]));
        } else if (group) {
          group.delete(edge.window);
          if (!group.size) active.delete(stepId);
        }
      }
    }
    if (active.size !== 1 || active.has(null) || at === planBoundary) continue;
    const parent = item.parentItemId && snapshotByRow.get(item.parentItemId);
    const nodePlan = item.nodeId && planByNode.get(item.nodeId);
    if ((parent && parent.planId !== current.planId) || (nodePlan && nodePlan !== current.planId))
      continue;
    if (!parent && !nodePlan && (competing > 0 || at === boundary)) continue;
    const group = active.values().next().value!;
    const { snapshot, stepId, origin } = group.values().next().value!;
    const itemNode = nodeFor(item.nodeId);
    const itemOrigin = verifiedOrigin(item, itemNode);
    if (
      !itemOrigin ||
      !compatibleOrigins(origin, itemOrigin) ||
      !compatibleOrigins(currentOrigin, itemOrigin)
    )
      continue;
    if (item.parentItemId && !parent && item.parentItemId !== snapshot.row?.parentItemId) continue;
    const directChild = parent && (!itemNode || itemNode.parentNodeId === parent.nodeId);
    if (
      !directChild &&
      item.nodeId !== snapshot.nodeId &&
      (scope === null ||
        executionScope(item.nodeId, nodes, runId, item.historyExecutionScopeId) !== scope)
    )
      continue;
    if (!directChild && item.nodeId === null) continue;
    const entries = records.get(stepId!);
    if (entries) entries.push(item);
    else records.set(stepId!, [item]);
  }
  return records;
}

export function indexTaskProgress(
  source: ProgressSource,
  visibility: ToolCallVisibility,
  nativeChild = false,
  childThread = nativeChild,
) {
  type Owner = RunId | Node;
  const byRun = new Map<Owner, RunWork>();
  const runs = new Map(source.runs.map((run) => [run.id, run]));
  const ownersByPrompt = new Map<MessageId, Owner | null>(
    source.runs.map((run) => [run.userMessageId, run.id]),
  );
  const nodes = new Map(source.nodes.map((node) => [node.id, node]));
  const nativeRoots = nativeChild
    ? source.nodes.filter((node) => node.runId === null && node.kind === "root_turn")
    : [];
  const rootsByTurn = new Map(
    nativeRoots.flatMap((node) =>
      node.providerTurnId ? [[node.providerTurnId, node] as const] : [],
    ),
  );
  const latestRoot = nativeRoots.at(-1);
  function ownerOf(runId: RunId | null, nodeId: NodeId | null, origin?: ProviderOrigin) {
    if (runId) return runId;
    if (!nativeChild) return undefined;
    const node = nodeId === null ? undefined : nodes.get(nodeId);
    const root = node
      ? nodes.get(node.rootNodeId)
      : origin?.providerTurnId && rootsByTurn.get(origin.providerTurnId);
    if (
      !root?.providerTurnId ||
      root.kind !== "root_turn" ||
      root.runId !== null ||
      (node && node.runId !== null) ||
      !compatibleOrigins(root, node) ||
      !compatibleOrigins(root, origin) ||
      !compatibleOrigins(node, origin)
    )
      return undefined;
    return root;
  }
  const workFor = (id: Owner) => {
    let work = byRun.get(id);
    if (!work) {
      work = {
        streaming: false,
        hasFinalAssistantText: false,
        plans: [],
        snapshots: [],
        planToolItems: [],
        delegateItems: [],
        activities: [],
        subagents: [],
        experts: [],
      };
      byRun.set(id, work);
    }
    return work;
  };
  for (const plan of source.plans) {
    const owner = ownerOf(plan.runId, plan.nodeId);
    if (plan.kind === "todo_list" && owner) workFor(owner).plans.push(plan);
  }
  for (const item of source.turnItems) {
    const owner = ownerOf(item.runId, item.nodeId, item);
    if (!owner) continue;
    if (item.deferredWork?.cursor && visibility !== "hideAll" && visibility !== "zen") {
      const work = workFor(owner);
      (work.deferredWork ??= { threadId: item.threadId, anchors: [] }).anchors.push({
        id: item.id,
        cursor: item.deferredWork.cursor,
        ordinal: item.ordinal,
      });
    }
    if (
      item.type === "user_message" &&
      (item.inputIntent === "turn_start" || item.inputIntent === "queued_turn")
    ) {
      // Earlier history pages can restore a turn's prompt without its run record.
      const held = ownersByPrompt.get(item.messageId);
      ownersByPrompt.set(item.messageId, held === undefined || held === owner ? owner : null);
    } else if (item.type === "assistant_message") {
      if (item.streaming) {
        const work = workFor(owner);
        work.streaming = true;
        if (childThread) work.phase = item.type;
      } else if (assistantItemHasFinalText(item)) {
        workFor(owner).hasFinalAssistantText = true;
      }
    } else if (item.type === "reasoning") {
      if (item.streaming) {
        const work = workFor(owner);
        work.streaming = true;
        if (childThread) work.phase = item.type;
      }
    } else if (item.type === "proposed_plan") {
      if (item.streaming) workFor(owner).streaming = true;
    } else if (item.type === "todo_list") workFor(owner).snapshots.push(item);
    else if (item.type === "dynamic_tool" && isPlanManagementTool(item.toolName)) {
      workFor(owner).planToolItems.push(item);
    } else {
      if (item.type === "dynamic_tool" && isDelegateFallbackTool(item.toolName)) {
        workFor(owner).delegateItems.push(item);
      }
      if (isActivity(item) && visibleActivity(item, visibility)) {
        const work = workFor(owner);
        if (item.type === "dynamic_tool" && item.toolName === "expert_context_preview") continue;
        if (item.type === "dynamic_tool" && item.toolName === "expert_api_activity") {
          work.experts.push({
            id: item.id,
            title: item.expertTitle ?? item.title,
            status: item.status,
            ...(item.expertModel ? { model: item.expertModel } : {}),
            activity:
              item.input === "tool_activity" &&
              isOrchestrationV2WorkActive(item.status) &&
              typeof item.output === "string"
                ? item.output
                : null,
          });
          if (item.input !== "tool_activity") continue;
        }
        work.activities.push(item);
      }
    }
  }
  for (const message of source.messages ?? []) {
    if (
      message.role === "assistant" &&
      message.runId &&
      !message.streaming &&
      message.text.trim().length > 0
    ) {
      workFor(message.runId).hasFinalAssistantText = true;
    }
  }
  for (const child of source.subagents) {
    const owner = ownerOf(child.runId, child.parentNodeId);
    if (owner) workFor(owner).subagents.push(child);
  }
  const wakeParents = new Map(
    source.messages?.flatMap((message) =>
      message.delegatedCompletion
        ? [[message.id, message.delegatedCompletion.parentRunId] as const]
        : [],
    ),
  );
  const parentRun = new Map<RunId, RunId>();
  const indexedRuns = new Set<RunId>();
  const continuedRuns = new Set<RunId>();
  const planContext = new Map<RunId, RunId>();
  let lastPlan: RunId | undefined;
  for (const run of source.runs) {
    if (run.freshContext) lastPlan = undefined;
    const delivery = run.delegatedCompletion?.delivery;
    if (delivery) wakeParents.set(delivery.messageId, run.id);
    const parent =
      run.manualContinuationOfRunId ??
      run.restartContinuationOfRunId ??
      run.usageLimitContinuationOfRunId ??
      wakeParents.get(run.userMessageId);
    if (parent && indexedRuns.has(parent) && !run.freshContext) {
      parentRun.set(run.id, parent);
      if (run.status !== "queued") continuedRuns.add(parent);
    }
    indexedRuns.add(run.id);
    const work = byRun.get(run.id);
    if (work && (work.plans.length || work.snapshots.length || work.planToolItems.length)) {
      const hasIncomplete = work.planToolItems.length
        ? deriveTaskPlanState({
            turnItems: work.planToolItems,
            runStatus: run.status,
            isStreaming: work.streaming,
            hasFinalAssistantText: work.hasFinalAssistantText,
          }).steps.some((step) => step.status !== "completed")
        : Boolean(
            planSnapshots(work)
              .findLast((s) => !s.superseded)
              ?.steps.some((step) => step.status !== "completed"),
          );
      lastPlan = hasIncomplete && run.status !== "rolled_back" ? run.id : undefined;
    } else if (lastPlan && work?.subagents.length) {
      // Manual follow-ups carry no task identity. Show the preceding plan as context only.
      planContext.set(run.id, lastPlan);
    } else if (!parent) lastPlan = undefined;
  }
  const progressFor = (
    owner: Owner | undefined,
    status: TaskProgressStatus | null,
    approval: ThreadPendingApproval | null,
    historical = false,
  ): TaskProgress | null => {
    if (visibility === "zen") return null;
    const work = owner && byRun.get(owner);
    let planOwner = owner;
    const chain: RunWork[] = [];
    let planWork: RunWork | undefined;
    let cursor = owner;
    // parentRun links only to earlier indexed runs, so the chain cannot cycle.
    while (cursor !== undefined) {
      const member = byRun.get(cursor);
      if (member) {
        chain.push(member);
        if (
          !planWork &&
          (member.plans.length || member.snapshots.length || member.planToolItems.length)
        ) {
          planOwner = cursor;
          planWork = member;
        }
      }
      planOwner = planWork ? planOwner : cursor;
      cursor = typeof cursor === "string" ? parentRun.get(cursor) : undefined;
    }
    const previous =
      !planWork && typeof planOwner === "string" ? planContext.get(planOwner) : undefined;
    if (previous) {
      planOwner = previous;
      planWork = byRun.get(previous);
    }
    chain.reverse();
    const snapshots = planWork && planSnapshots(planWork);
    const current =
      snapshots?.findLast((s) => !s.superseded) ?? (historical ? snapshots?.at(-1) : undefined);
    const planTurnItems = planWork
      ? [...planWork.planToolItems, ...chain.flatMap((member) => member.delegateItems)]
      : chain.flatMap((member) => member.delegateItems);
    const plan = deriveTaskPlanState({
      turnItems: planTurnItems,
      ...(current?.steps ? { planSteps: current.steps } : {}),
      runStatus: previous ? null : status,
      isStreaming: work?.streaming ?? false,
      hasFinalAssistantText: chain.some((member) => member.hasFinalAssistantText),
      ...(current && Number.isFinite(current.at) ? { updatedAt: current.at } : {}),
    });
    const run = typeof owner === "string" ? runs.get(owner) : owner;
    const runEnd = run?.completedAt
      ? DateTime.toEpochMillis(run.completedAt)
      : status && isTaskInProgress(status)
        ? Infinity
        : null;
    const experts = chain.flatMap((member) => member.experts);
    const activity =
      status && isTaskInProgress(status) && !approval && work
        ? currentRunActivity(work.activities)
        : null;
    const subagents = chain.flatMap((member) => member.subagents);
    const phase =
      childThread && status && isTaskInProgress(status)
        ? (work?.phase ??
          (!activity &&
          !current?.steps.length &&
          !plan.steps.length &&
          !subagents.length &&
          !experts.length &&
          !approval
            ? "waiting"
            : undefined))
        : undefined;
    if (
      !current?.steps.length &&
      !plan.steps.length &&
      !experts.length &&
      !subagents.length &&
      !activity &&
      !approval &&
      !phase
    )
      return null;
    const planRun = typeof planOwner === "string" ? runs.get(planOwner) : planOwner;
    const endOfPlanRun = planRun?.completedAt
      ? DateTime.toEpochMillis(planRun.completedAt)
      : runEnd;
    let records: TaskProgress["stepActivities"] | undefined;
    return {
      status,
      ...(previous ? { previousPlan: true } : {}),
      ...(phase ? { phase } : {}),
      waitingForApproval: approval !== null,
      approvalDetail: approval?.detail ?? approval?.reason ?? approval?.appName ?? null,
      activity,
      steps: current?.steps ?? planItemsToOrchestrationSteps(plan.steps),
      plan,
      planSteps: plan.steps,
      ...(current?.steps.length && planWork?.deferredWork
        ? {
            deferredWork: {
              threadId: planWork.deferredWork.threadId,
              anchors: planWork.deferredWork.anchors
                .toSorted((a, b) => a.ordinal - b.ordinal)
                .map(({ id, cursor }) => ({ id, cursor })),
            },
          }
        : {}),
      subagents,
      experts,
      get stepActivities() {
        return (records ??=
          current && planWork && snapshots
            ? stepRecords(
                planWork,
                snapshots,
                current,
                nodes,
                typeof planOwner === "string" ? planOwner : null,
                endOfPlanRun,
              )
            : new Map());
      },
    };
  };
  const history = new Map<Owner, TaskProgress | null>();
  return {
    forRun(
      id: RunId | null,
      status: TaskProgressStatus | null,
      approval: ThreadPendingApproval | null,
    ) {
      return progressFor(id ?? latestRoot, status, approval);
    },
    forMessage(messageId: MessageId, footerRunId: RunId | null) {
      const owner = ownersByPrompt.get(messageId);
      if (!owner || owner === (footerRunId ?? latestRoot)) return null;
      if (typeof owner === "string" && continuedRuns.has(owner)) return null;
      if (!history.has(owner)) {
        const status = typeof owner === "string" ? runs.get(owner)?.status : owner.status;
        history.set(owner, progressFor(owner, status ?? null, null, true));
      }
      return history.get(owner) ?? null;
    },
  };
}

export function useTaskProgress(
  source: ThreadStructure | null,
  visibility: ToolCallVisibility,
  nativeChild: boolean,
  runId: RunId | null,
  status: TaskProgressStatus | null,
  approval: ThreadPendingApproval | null,
) {
  const childThread = nativeChild || source?.thread.lineage.relationshipToParent === "subagent";
  const { plans, runs, nodes, turnItems, subagents, messages } = source ?? {};
  // oxlint-disable-next-line coop/no-manual-memo -- The compiled chat otherwise reindexes all loaded work during unrelated renders.
  const index = useMemo(
    () =>
      plans && runs && nodes && turnItems && subagents && visibility !== "zen"
        ? indexTaskProgress(
            { plans, runs, nodes, turnItems, subagents, messages },
            visibility,
            nativeChild,
            childThread,
          )
        : null,
    [plans, runs, nodes, turnItems, subagents, messages, visibility, nativeChild, childThread],
  );
  // oxlint-disable-next-line coop/no-manual-memo -- Mounted history rows subscribe to this lookup by identity.
  const historicalTaskProgress = useCallback(
    (messageId: MessageId) => index?.forMessage(messageId, runId) ?? null,
    [index, runId],
  );
  // oxlint-disable-next-line coop/no-manual-memo -- Retain the active card and its lazy records through unrelated chat renders.
  const taskProgress = useMemo(
    () => index?.forRun(runId, status, approval) ?? null,
    [index, runId, status, approval],
  );
  return { taskProgress, historicalTaskProgress };
}

export interface MergedDelegatedSubagentGroup {
  readonly key: string;
  readonly primary: OrchestrationV2Subagent;
  readonly title: string | null;
  readonly members: ReadonlyArray<OrchestrationV2Subagent>;
  readonly relayCount: number;
  readonly quotaFallbackUsed: boolean;
  readonly quotaFallbackModel: string | undefined;
}

export function groupRelayDelegatedSubagents(
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
  environmentId: EnvironmentId,
  resolveChildTags: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => ReadonlyArray<string> | undefined,
): MergedDelegatedSubagentGroup[] {
  const buckets = new Map<
    string,
    Array<{
      subagent: OrchestrationV2Subagent;
      tags: ReadonlyArray<string> | undefined;
      relayIndex: number | undefined;
      order: number;
    }>
  >();

  subagents.forEach((subagent, order) => {
    const childId = subagent.remoteChild?.threadId ?? subagent.childThreadId;
    const childEnv = subagent.remoteChild?.environmentId ?? environmentId;
    const tags = childId === null ? undefined : resolveChildTags(childEnv, childId);
    const relayRoot = childId === null ? undefined : (parseRelayRootThreadTag(tags) ?? childId);
    const key =
      relayRoot !== undefined ? `relay:${childEnv}:${relayRoot}` : `subagent:${subagent.id}`;
    const relayIndex = parseRelayIndexThreadTag(tags);
    const existing = buckets.get(key);
    const entry = { subagent, tags, relayIndex, order };
    if (existing) {
      existing.push(entry);
    } else {
      buckets.set(key, [entry]);
    }
  });

  const groups: MergedDelegatedSubagentGroup[] = [];
  for (const [key, entries] of buckets) {
    const sorted = entries.toSorted((left, right) => {
      if (
        left.relayIndex !== undefined &&
        right.relayIndex !== undefined &&
        left.relayIndex !== right.relayIndex
      ) {
        return left.relayIndex - right.relayIndex;
      }
      return left.order - right.order;
    });
    const primary = sorted.at(-1)!.subagent;
    const firstTitle = sorted[0]!.subagent.title;
    let maxIndex = 0;
    let quotaFallbackUsed = false;
    let quotaFallbackModel: string | undefined;
    for (const [idx, entry] of sorted.entries()) {
      maxIndex = Math.max(maxIndex, entry.relayIndex ?? idx);
      const fallbackModel = parseQuotaFallbackModelThreadTag(entry.tags);
      if (hasQuotaFallbackThreadTag(entry.tags) || fallbackModel !== undefined) {
        quotaFallbackUsed = true;
        if (fallbackModel !== undefined) quotaFallbackModel = fallbackModel;
      }
    }
    groups.push({
      key,
      primary,
      title: primary.title ?? firstTitle,
      members: sorted.map((entry) => entry.subagent),
      relayCount: Math.max(sorted.length, maxIndex + 1),
      quotaFallbackUsed,
      quotaFallbackModel,
    });
  }
  return groups;
}
