import {
  isOrchestrationV2WorkActive,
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
  readonly plans: Plan[];
  readonly snapshots: Todo[];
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
      work = { plans: [], snapshots: [], activities: [], subagents: [], experts: [] };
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
    } else if (
      childThread &&
      (item.type === "reasoning" || item.type === "assistant_message") &&
      item.streaming
    ) {
      workFor(owner).phase = item.type;
    } else if (item.type === "todo_list") workFor(owner).snapshots.push(item);
    else if (isActivity(item) && visibleActivity(item, visibility)) {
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
    if (work && (work.plans.length || work.snapshots.length)) {
      const plan = planSnapshots(work).findLast((s) => !s.superseded);
      lastPlan =
        plan?.steps.some((step) => step.status !== "completed") && run.status !== "rolled_back"
          ? run.id
          : undefined;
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
        if (!planWork && (member.plans.length || member.snapshots.length)) {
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
          (!activity && !current?.steps.length && !subagents.length && !experts.length && !approval
            ? "waiting"
            : undefined))
        : undefined;
    if (
      !current?.steps.length &&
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
      steps: current?.steps ?? [],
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
