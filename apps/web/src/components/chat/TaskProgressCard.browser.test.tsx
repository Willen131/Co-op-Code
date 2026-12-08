import { EnvironmentId } from "@coop-code/contracts";
import { expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import { TaskProgressCard } from "./TaskProgressCard";
import type { TaskPlanItem, TaskProgress, TaskProgressStatus } from "./taskProgress.logic";

const environmentId = EnvironmentId.make("env-1");
const openThread = () => {};

function buildProgress({
  status,
  previousPlan,
  planSteps,
}: {
  readonly status: TaskProgressStatus;
  readonly previousPlan?: true;
  readonly planSteps: readonly TaskPlanItem[];
}): TaskProgress {
  return {
    status,
    ...(previousPlan ? { previousPlan: true } : {}),
    waitingForApproval: false,
    approvalDetail: null,
    activity: null,
    steps: planSteps.map((step) => ({
      id: step.id,
      text: step.title,
      status:
        step.status === "completed"
          ? "completed"
          : step.status === "in_progress"
            ? "running"
            : "pending",
    })),
    plan: { steps: planSteps },
    planSteps,
    stepActivities: new Map(),
    subagents: [],
    experts: [],
  };
}

const quarterDoneSteps: readonly TaskPlanItem[] = [
  { id: "1", title: "Audit state machine", status: "completed" },
  { id: "2", title: "Implement cross-turn spinner", status: "in_progress" },
  { id: "3", title: "Verify replay", status: "pending" },
  { id: "4", title: "Summarize results", status: "pending" },
];

it("renders the active spinner arc without Previous plan for a live cross-turn 1/4 plan", async () => {
  const progress = buildProgress({
    status: "running",
    planSteps: quarterDoneSteps,
  });
  await using screen = await render(
    <TaskProgressCard
      progress={progress}
      environmentId={environmentId}
      onOpenThread={openThread}
    />,
  );
  expect(screen.container.querySelector("[data-task-plan-spinner-arc]")).not.toBeNull();
  expect(screen.container.textContent).toContain("Implement cross-turn spinner");
  expect(screen.container.textContent).toContain("Completed 1/4");
  expect(screen.container.textContent).not.toContain("Previous plan");
});

it("renders Previous plan without a spinner arc once a cross-turn unfinished plan stops", async () => {
  const progress = buildProgress({
    status: "completed",
    previousPlan: true,
    planSteps: quarterDoneSteps,
  });
  await using screen = await render(
    <TaskProgressCard
      progress={progress}
      environmentId={environmentId}
      onOpenThread={openThread}
    />,
  );
  expect(screen.container.querySelector("[data-task-plan-spinner-arc]")).toBeNull();
  expect(screen.container.textContent).toContain("Previous plan");
  expect(screen.container.textContent).toContain("Completed 1/4");
});
