import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2PlanStep,
  type OrchestrationV2RunStatus,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItemStatus,
  type RunId,
  type ScopedThreadRef,
} from "@coop-code/contracts";
import type { ThreadStructure } from "@coop-code/client-runtime/state/models";
import { useQuietThreadProjection } from "../../state/entities";

export type TaskProgressStatus = OrchestrationV2RunStatus | OrchestrationV2TurnItemStatus;

export function isTaskInProgress(status: TaskProgressStatus): boolean {
  return (
    status === "preparing" ||
    status === "starting" ||
    status === "queued" ||
    isOrchestrationV2WorkActive(status)
  );
}

export function currentTaskSteps(
  plans: ThreadStructure["plans"],
  runId: RunId | null,
): ReadonlyArray<OrchestrationV2PlanStep> {
  const plan = plans.findLast(
    (entry) => entry.kind === "todo_list" && entry.runId === runId && entry.status !== "superseded",
  );
  return plan?.kind === "todo_list" ? plan.steps : [];
}

export interface TaskProgress {
  readonly status: TaskProgressStatus | null;
  readonly waitingForApproval: boolean;
  readonly steps: ReadonlyArray<OrchestrationV2PlanStep>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly experts: ReadonlyArray<{
    readonly id: string;
    readonly title: string | null;
    readonly status: OrchestrationV2TurnItemStatus;
    readonly activity: string | null;
  }>;
}

export function useTaskProgress(
  threadRef: ScopedThreadRef | null,
  runId: RunId | null,
  status: TaskProgressStatus | null,
  waitingForApproval: boolean,
): TaskProgress | null {
  const projection = useQuietThreadProjection(threadRef)?.projection;
  if (!projection) return null;
  const subagents = projection.subagents.filter(
    (child) => child.runId === runId || isOrchestrationV2WorkActive(child.status),
  );
  const experts = projection.turnItems.flatMap((item) =>
    item.type === "dynamic_tool" &&
    item.toolName === "expert_api_activity" &&
    (item.runId === runId || isOrchestrationV2WorkActive(item.status))
      ? [
          {
            id: item.id,
            title: item.title,
            status: item.status,
            activity:
              isOrchestrationV2WorkActive(item.status) &&
              item.input === "tool_activity" &&
              typeof item.output === "string"
                ? item.output
                : null,
          },
        ]
      : [],
  );
  if (status === null && !waitingForApproval && subagents.length === 0 && experts.length === 0) {
    return null;
  }
  return {
    status,
    waitingForApproval,
    steps: currentTaskSteps(projection.plans, runId),
    subagents,
    experts,
  };
}
