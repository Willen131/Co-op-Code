import {
  deriveProviderSubagentStatus,
  deriveThreadActivityRun,
} from "@coop-code/client-runtime/state/thread-execution";
import { scopeThreadRef } from "@coop-code/client-runtime/environment";
import { formatSubagentDisplayTitle } from "@coop-code/client-runtime/state/subagent-display";
import { derivePendingThreadRequests } from "@coop-code/client-runtime/state/thread-requests";
import type { EnvironmentId, OrchestrationV2Subagent, ThreadId } from "@coop-code/contracts";
import { useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  CircleDotIcon,
  CircleIcon,
  ListChecksIcon,
  XCircleIcon,
} from "lucide-react";
import { memo, type ReactNode } from "react";
import { cn } from "~/lib/utils";
import { useQuietThreadProjection } from "../../state/entities";
import { InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import {
  currentTaskSteps,
  isTaskInProgress,
  type TaskProgress,
  type TaskProgressStatus,
} from "./taskProgress.logic";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";

function ProgressStatus({
  status,
  waitingForApproval = false,
}: {
  readonly status: TaskProgressStatus | null;
  readonly waitingForApproval?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  if (waitingForApproval) {
    return <span className="shrink-0 text-warning-foreground">{gt("Waiting for approval")}</span>;
  }
  return status === null ? null : (
    <span className={cn("shrink-0", status === "failed" && "text-destructive")}>
      {threadRelationshipStatusLabel(status, messages)}
    </span>
  );
}

function ProgressMark({ status }: { readonly status: TaskProgressStatus }) {
  const Icon =
    status === "completed"
      ? CheckCircle2Icon
      : status === "failed" || status === "cancelled" || status === "interrupted"
        ? XCircleIcon
        : status === "running" || status === "waiting"
          ? CircleDotIcon
          : CircleIcon;
  return (
    <Icon
      aria-hidden
      className={cn(
        "mt-0.5 size-3.5 shrink-0",
        status === "completed" ? "text-success" : status === "running" && "text-info",
      )}
    />
  );
}

function DelegatedProgressRow({
  title,
  status,
  detail,
  waitingForApproval,
}: {
  readonly title: ReactNode;
  readonly status: TaskProgressStatus;
  readonly detail: string | null;
  readonly waitingForApproval?: boolean;
}) {
  return (
    <li className="flex min-w-0 items-start gap-2">
      <ProgressMark status={status} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <div className="min-w-0 text-foreground [overflow-wrap:anywhere]">{title}</div>
          <ProgressStatus status={status} waitingForApproval={waitingForApproval ?? false} />
        </div>
        {detail && <p className="mt-0.5 line-clamp-2 [overflow-wrap:anywhere]">{detail}</p>}
      </div>
    </li>
  );
}

type OpenThread = (threadId: ThreadId, environmentId: EnvironmentId) => void;

function ChildProgress({
  child,
  environmentId,
  onOpenThread,
}: {
  readonly child: OrchestrationV2Subagent;
  readonly environmentId: EnvironmentId;
  readonly onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const childId = child.remoteChild?.threadId ?? child.childThreadId;
  const childEnvironment = child.remoteChild?.environmentId ?? environmentId;
  const childProjection = useQuietThreadProjection(
    childId !== null && isTaskInProgress(child.status)
      ? scopeThreadRef(childEnvironment, childId)
      : null,
  )?.projection;
  const run = childProjection ? deriveThreadActivityRun(childProjection) : null;
  const childTurnStatus =
    run?.status ?? (childProjection && deriveProviderSubagentStatus(childProjection)?.status);
  const status =
    childTurnStatus && isTaskInProgress(childTurnStatus) ? childTurnStatus : child.status;
  const waitingForApproval = childProjection
    ? derivePendingThreadRequests(childProjection).approvals.length > 0
    : false;
  const step =
    childProjection && isTaskInProgress(status)
      ? currentTaskSteps(childProjection.plans, run?.runId ?? null).find(
          (entry) => entry.status === "running",
        )?.text
      : undefined;
  const title = formatSubagentDisplayTitle(child.title ?? gt("Subagent"));
  return (
    <DelegatedProgressRow
      title={
        childId === null ? (
          title
        ) : (
          <InlineButton
            className="max-w-full"
            onClick={() => onOpenThread(childId, childEnvironment)}
          >
            <span className="truncate">{title}</span>
            <ArrowUpRightIcon aria-hidden className="shrink-0" />
          </InlineButton>
        )
      }
      status={status}
      waitingForApproval={waitingForApproval}
      detail={step ?? child.progress ?? null}
    />
  );
}

export const TaskProgressCard = memo(function TaskProgressCard({
  progress,
  environmentId,
  onOpenThread,
}: {
  readonly progress: TaskProgress;
  readonly environmentId: EnvironmentId;
  readonly onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { steps, subagents, experts, status, waitingForApproval } = progress;
  const runningStep =
    status !== null && isTaskInProgress(status)
      ? steps.find((step) => step.status === "running")
      : undefined;
  const activeStepStatus =
    runningStep === undefined ? "pending" : waitingForApproval ? "waiting" : "running";
  const delegatedCount = subagents.length + experts.length;
  const activeDelegations =
    subagents.filter((child) => isTaskInProgress(child.status)).length +
    experts.filter((expert) => isTaskInProgress(expert.status)).length;
  const hasDetails = steps.length > 0 || delegatedCount > 0;
  const header = (
    <>
      <ListChecksIcon aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 text-start">
        <span className="block font-medium text-foreground">{gt("Task progress")}</span>
        {runningStep && <span className="block truncate">{runningStep.text}</span>}
      </span>
      <span className="flex shrink-0 flex-col items-end">
        <ProgressStatus status={status} waitingForApproval={waitingForApproval} />
        {activeDelegations > 0 && (
          <span>
            {gt("{count, plural, one {# active delegation} other {# active delegations}}", {
              count: activeDelegations,
            })}
          </span>
        )}
      </span>
    </>
  );
  const headerClassName = "flex w-full min-w-0 items-center gap-2.5 px-3 py-2.5";
  return (
    <div className="chat-content-lane pb-2" data-testid="task-progress">
      <div className="rounded-lg border border-border/75 bg-card text-xs text-muted-foreground">
        <Collapsible>
          {hasDetails ? (
            <CollapsibleTrigger
              className={cn(
                headerClassName,
                "group rounded-lg hover:bg-accent/45 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
              )}
            >
              {header}
              <ChevronDownIcon
                aria-hidden
                className="size-3.5 shrink-0 group-data-panel-open:rotate-180"
              />
            </CollapsibleTrigger>
          ) : (
            <div className={headerClassName}>{header}</div>
          )}
          {hasDetails && (
            <CollapsiblePanel animate={false}>
              <div className="space-y-3 border-t border-border/65 px-3 py-2.5">
                {steps.length > 0 && (
                  <ol className="space-y-1.5">
                    {steps.map((step) => {
                      const stepStatus = step.status === "running" ? activeStepStatus : step.status;
                      return (
                        <li key={step.id} className="flex min-w-0 items-start gap-2">
                          <ProgressMark status={stepStatus} />
                          <span className="sr-only">
                            {threadRelationshipStatusLabel(stepStatus, messages)}
                          </span>
                          <span
                            className={cn(
                              "min-w-0 [overflow-wrap:anywhere]",
                              runningStep?.id === step.id && "font-medium text-foreground",
                            )}
                          >
                            {step.text}
                          </span>
                        </li>
                      );
                    })}
                  </ol>
                )}
                {delegatedCount > 0 && (
                  <div className="space-y-1.5">
                    <p className="font-medium text-foreground">{gt("Delegated tasks")}</p>
                    <ul className="space-y-2">
                      {subagents.map((child) => (
                        <ChildProgress
                          key={child.id}
                          child={child}
                          environmentId={environmentId}
                          onOpenThread={onOpenThread}
                        />
                      ))}
                      {experts.map((expert) => (
                        <DelegatedProgressRow
                          key={expert.id}
                          title={expert.title ?? gt("API delegation")}
                          status={expert.status}
                          detail={expert.activity}
                        />
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </CollapsiblePanel>
          )}
        </Collapsible>
      </div>
    </div>
  );
});
