import { EnvironmentId } from "@coop-code/contracts";
import { userEvent } from "vite-plus/test/browser";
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
            : step.status === "failed"
              ? "failed"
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

it("renders failed steps distinctly without a spinner arc or Not started label", async () => {
  const failedSteps: readonly TaskPlanItem[] = [
    { id: "1", title: "Audit logs", status: "completed" },
    { id: "2", title: "Apply hotfix", status: "failed" },
    { id: "3", title: "Verify deployment", status: "pending" },
  ];
  const progress = buildProgress({
    status: "completed",
    planSteps: failedSteps,
  });
  await using screen = await render(
    <TaskProgressCard
      progress={progress}
      environmentId={environmentId}
      onOpenThread={openThread}
    />,
  );
  expect(screen.container.querySelector("[data-task-plan-spinner-arc]")).toBeNull();
  expect(
    screen.container.querySelector('[data-task-plan-icon][data-status="failed"]'),
  ).not.toBeNull();
  expect(screen.container.textContent).toContain("Apply hotfix");
  expect(screen.container.textContent).toContain("Failed");

  const trigger = screen.container.querySelector<HTMLButtonElement>(
    "[data-task-plan-header-trigger]",
  );
  expect(trigger).not.toBeNull();
  await userEvent.click(trigger!);

  const failedTitle = screen.container.querySelector(
    '[data-task-plan-step-title][data-status="failed"]',
  );
  expect(failedTitle?.textContent).toBe("Apply hotfix");
  const failedRow = failedTitle?.closest("[data-task-plan-step-row]");
  expect(failedRow?.textContent).toContain("Failed");
  expect(failedRow?.textContent).not.toContain("Not started");
  expect(failedRow?.querySelector("[data-task-plan-spinner-arc]")).toBeNull();
});

it("does not show a failed step as actively running during a live turn", async () => {
  const progress = buildProgress({
    status: "running",
    planSteps: [
      { id: "1", title: "Inspect", status: "completed" },
      { id: "2", title: "Build release", status: "failed" },
    ],
  });
  await using screen = await render(
    <TaskProgressCard
      progress={progress}
      environmentId={environmentId}
      onOpenThread={openThread}
    />,
  );
  expect(screen.container.querySelector("[data-task-plan-spinner-arc]")).toBeNull();
  expect(
    screen.container.querySelector('[data-task-plan-icon][data-status="failed"]'),
  ).not.toBeNull();
  expect(screen.container.textContent).toContain("Build release");
  expect(screen.container.textContent).toContain("Failed");
});
