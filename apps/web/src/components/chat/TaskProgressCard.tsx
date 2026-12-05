import {
  deriveProviderSubagentStatus,
  deriveThreadActivityRun,
} from "@coop-code/client-runtime/state/thread-execution";
import {
  collectToolFilePaths,
  dynamicToolTitle,
  searchToolLabelParts,
} from "@coop-code/shared/toolActivity";
import {
  commandDisplayText,
  commandProgramName,
} from "@coop-code/client-runtime/work-log/command-label";
import type { CommandOutputView } from "@coop-code/client-runtime/state/command-output";
import {
  turnItemDetailRevision,
  turnItemOutputText,
} from "@coop-code/client-runtime/work-log/item-detail";
import { containsActivityCredential } from "@coop-code/shared/activityPrivacy";
import { commandIndicatesFailure } from "@coop-code/shared/toolOutput";
import { scopeThreadRef } from "@coop-code/client-runtime/environment";
import { formatSubagentDisplayTitle } from "@coop-code/client-runtime/state/subagent-display";
import { derivePendingThreadRequests } from "@coop-code/client-runtime/state/thread-requests";
import type { EnvironmentId, OrchestrationV2Subagent, ThreadId } from "@coop-code/contracts";
import * as Predicate from "effect/Predicate";
import { useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleDotIcon,
  CircleIcon,
  ListChecksIcon,
  XCircleIcon,
} from "lucide-react";
import { memo, type ReactNode, useState } from "react";
import { cn } from "~/lib/utils";
import { connectionRetryLabel } from "../../session-logic";
import { useQuietThreadProjection } from "../../state/entities";
import { useTurnItemDetail } from "../../state/queries";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import {
  useTaskProgress,
  isTaskInProgress,
  taskActivityStatus,
  type Activity,
  type TaskProgress,
  type TaskProgressStatus,
} from "./taskProgress.logic";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { useCommandOutputStreaming } from "./CommandOutputPanel";
import {
  useTaskProgressWorkHistory,
  type TaskProgressDeferredWork,
} from "./useTaskProgressWorkHistory";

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
        "size-3.5 shrink-0",
        status === "failed" && "text-destructive",
        status === "waiting" && "text-warning-foreground",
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
  readonly detail: ReactNode;
  readonly waitingForApproval?: boolean;
}) {
  const gt = useGT();
  return (
    <li className="flex min-w-0 items-start gap-2">
      <ProgressMark status={waitingForApproval ? "waiting" : status} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <div className="min-w-0 text-foreground [overflow-wrap:anywhere]">{title}</div>
          <ProgressStatus status={status} waitingForApproval={waitingForApproval ?? false} />
        </div>
        {detail && (
          <p className="mt-0.5 line-clamp-2 [overflow-wrap:anywhere]">
            {typeof detail === "string" && containsActivityCredential(detail)
              ? gt("Sensitive activity")
              : detail}
          </p>
        )}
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
  const m = useMessages();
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
  const visibility = useClientSettings((settings) => settings.toolCallVisibility);
  const { taskProgress: progress } = useTaskProgress(
    childProjection ?? null,
    visibility,
    child.origin === "provider_native",
    run?.runId ?? null,
    status,
    null,
  );
  const step =
    !progress?.previousPlan && progress?.steps.find((entry) => entry.status === "running")?.text;
  const currentActivity =
    progress?.activity && (!progress.phase || progress.activity.status === "running") ? (
      <ActivitySummary item={progress.activity} current />
    ) : null;
  const title = formatSubagentDisplayTitle(
    child.title && !containsActivityCredential(child.title) ? child.title : gt("Subagent"),
  );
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
      detail={
        isTaskInProgress(child.status) && child.connectionRetry
          ? connectionRetryLabel(child.connectionRetry, m)
          : step ||
            currentActivity ||
            child.progress ||
            (progress?.phase ? <ChildPhase phase={progress.phase} /> : null) ||
            (isTaskInProgress(status) ? gt("Waiting for activity") : null)
      }
    />
  );
}

function ChildPhase({ phase }: { readonly phase: NonNullable<TaskProgress["phase"]> }) {
  const gt = useGT();
  return phase === "reasoning"
    ? gt("Thinking")
    : phase === "assistant_message"
      ? gt("Writing a response")
      : gt("Waiting for activity");
}

function ExpertTitle({ title }: { readonly title: string | null }) {
  const gt = useGT();
  switch (title) {
    case "Research sources":
      return gt("Research sources");
    case "Compare sources":
      return gt("Compare sources");
    case "Analyze material":
      return gt("Analyze material");
    case "Review changes":
      return gt("Review changes");
    case "Analyze files":
      return gt("Analyze files");
    default:
      return title && !containsActivityCredential(title) ? title : gt("API delegation");
  }
}

function ActivitySummary({
  item,
  current = false,
  stepStatus,
}: {
  readonly item: Activity;
  readonly current?: boolean;
  readonly stepStatus?: TaskProgressStatus;
}) {
  const gt = useGT();
  const messages = useMessages();
  const status = taskActivityStatus(item, stepStatus);
  const running = status === "running";
  let action: string;
  switch (item.type) {
    case "command_execution": {
      const command = commandDisplayText(item.input);
      action =
        (command.length > 180 || command.includes("\n")
          ? (running && item.title) || commandProgramName(command)
          : command) || gt("Command");
      break;
    }
    case "file_change":
      action =
        status === "completed"
          ? gt("Changed {fileName}", { fileName: item.fileName })
          : gt("Edit {file}", { file: item.fileName });
      break;
    case "file_search":
      action = [status === "completed" ? gt("Searched files") : gt("Search files"), item.pattern]
        .filter(Boolean)
        .join(" · ");
      break;
    case "web_search":
      action = [gt("Web search"), item.patterns?.[0]].filter(Boolean).join(" · ");
      break;
    case "dynamic_tool": {
      const tool =
        (running
          ? (dynamicToolTitle(item.toolName, item.input, item.title) ?? item.title)
          : null) ??
        (item.toolName === "expert_api_activity" ? gt("API delegation") : null) ??
        item.toolName ??
        gt("Tool");
      const { query, glob } = searchToolLabelParts(
        Predicate.isObject(item.input) ? item.input : undefined,
      );
      const subject = query ?? glob ?? collectToolFilePaths(item.input)[0];
      action =
        (item.toolName === "expert_api_activity" &&
          item.input === "tool_activity" &&
          typeof item.output === "string" &&
          running &&
          item.output) ||
        (subject && !tool.includes(subject) ? `${tool} · ${subject}` : tool);
      break;
    }
    case "subagent":
      action = (running && item.title) || gt("Subagent");
      break;
    case "compaction":
      action = gt("Context compaction");
      break;
  }
  const label =
    status === null
      ? gt("Activity")
      : current && status === "completed"
        ? gt("Last completed")
        : threadRelationshipStatusLabel(status, messages);
  return (
    <span className={cn("block truncate", status === "failed" && "text-destructive")}>
      {label} ·{" "}
      {containsActivityCredential(action)
        ? gt("Sensitive activity")
        : action.trim().slice(0, 180).split("\n", 1)[0]}
    </span>
  );
}

function toolResultText(output: unknown, singleBlock = false) {
  const jsonEnvelope = /^\s*(?:\{\s*"|\[\s*[{"])/;
  if (typeof output === "string") return jsonEnvelope.test(output) ? null : output;
  const content = Predicate.isObject(output) ? output.content : output;
  if (!Array.isArray(content) || (singleBlock && content.length !== 1)) return null;
  return content
    .flatMap((block: unknown) =>
      Predicate.isObject(block) &&
      (block.type === "text" || block.type === "inputText") &&
      typeof block.text === "string" &&
      !jsonEnvelope.test(block.text)
        ? [block.text]
        : [],
    )
    .join("\n");
}

type OutputActivity = Extract<
  Activity,
  {
    type: "file_change" | "command_execution" | "dynamic_tool" | "web_search" | "file_search";
  }
>;

function hasActivityOutput(item: Activity): item is OutputActivity {
  switch (item.type) {
    case "file_change":
    case "command_execution":
      return true;
    case "file_search":
    case "web_search":
      return Boolean(item.results?.length);
    case "dynamic_tool":
      return (
        item.toolName !== "expert_context_preview" &&
        item.toolName !== "expert_api_activity" &&
        (item.outputOmitted === true || item.output != null)
      );
    default:
      return false;
  }
}

function withholdsOutput(item: OutputActivity) {
  const credentialFile =
    /(?:^|[\s'"\\/])(?:\.env(?:\.[\w.-]+)?|id_(?:rsa|ed25519)|[^\s/\\]+\.(?:pem|p12|pfx|key))(?:$|[\s'"])/i;
  switch (item.type) {
    case "file_change":
      return credentialFile.test(item.fileName);
    case "command_execution":
      return containsActivityCredential(item.input) || credentialFile.test(item.input);
    case "dynamic_tool":
      return collectToolFilePaths(item.input).some((path) => credentialFile.test(path));
    default:
      return false;
  }
}

function completedResult(item: Activity) {
  if (item.status !== "completed" || !hasActivityOutput(item) || withholdsOutput(item)) return null;
  if (
    item.type === "file_change" &&
    (item.additions !== undefined || item.deletions !== undefined)
  ) {
    return containsActivityCredential(item.fileName)
      ? null
      : `${item.fileName} · +${item.additions ?? 0} −${item.deletions ?? 0}`;
  }
  if (item.type !== "command_execution" && item.type !== "dynamic_tool") return null;
  if (item.outputOmitted || (item.type === "command_execution" && commandIndicatesFailure(item)))
    return null;
  const text = item.type === "command_execution" ? item.output : toolResultText(item.output, true);
  if (!text || text.length > 140) return null;
  const line = text.trim();
  // A short line of file content is still file content. Only promote recognizable outcomes.
  const outcome =
    /\b(?:passed|succeeded|completed|verified|created|updated|removed|matches|results|no changes|up to date)\b|通过|已完成|已更新|已创建|无更改/iu;
  return outcome.test(line) && !/[\r\n\u001b<>{}@]/.test(line) && !containsActivityCredential(line)
    ? line
    : null;
}

function ActivityOutput({
  item,
  environmentId,
}: {
  readonly item: OutputActivity;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const environmentStreamsCommands = useCommandOutputStreaming(environmentId);
  const sensitive = withholdsOutput(item);
  const stream = !sensitive && item.type === "command_execution" && environmentStreamsCommands;
  const command = useEnvironmentQuery<CommandOutputView, unknown>(
    stream
      ? orchestrationEnvironment.v2.commandOutput({
          environmentId,
          input: { threadId: item.threadId, itemId: item.id },
        })
      : null,
  );
  const fetchDetail =
    item.type === "file_change"
      ? item.diffStr === undefined && item.oldStr === undefined && item.newStr === undefined
      : !stream &&
        (item.type === "command_execution" || item.type === "dynamic_tool") &&
        item.outputOmitted === true;
  const detail = useTurnItemDetail(
    fetchDetail && !sensitive
      ? {
          environmentId,
          threadId: item.threadId,
          itemId: item.id,
          revision: turnItemDetailRevision(item),
        }
      : null,
  );
  if (sensitive) return <p>{gt("Sensitive output hidden")}</p>;
  const fetched = detail.data?.item;
  const source = fetched?.type === item.type ? fetched : item;
  let text: string | undefined | null;
  if (source.type === "file_change") {
    text =
      source.diffStr ??
      [
        source.oldStr !== undefined && `${gt("Recorded content before")}\n${source.oldStr}`,
        source.newStr !== undefined && `${gt("Recorded content after")}\n${source.newStr}`,
      ]
        .filter(Boolean)
        .join("\n");
    if (!text && (source.additions !== undefined || source.deletions !== undefined)) {
      text = `+${source.additions ?? 0} −${source.deletions ?? 0}`;
    }
  } else if (source.type === "dynamic_tool") {
    text = source.outputOmitted ? null : toolResultText(source.output);
  } else if (stream) {
    text = command.data?.output.text;
  } else {
    text = turnItemOutputText(source);
  }
  if (detail.isPending || (stream && command.data === null && !command.error))
    return <p>{gt("Loading output…")}</p>;
  if (command.error || (fetchDetail && (detail.error || fetched === null)))
    return <p>{gt("Output is no longer available.")}</p>;
  if (!text?.trim()) return <p>{gt("No text output to preview.")}</p>;
  if (containsActivityCredential(text)) return <p>{gt("Sensitive output hidden")}</p>;
  return (
    <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-2xs select-text">
      {text.length > 4_000 ? `${text.slice(0, 4_000)}…` : text}
    </pre>
  );
}

function StepOutputs({
  outputs,
  environmentId,
  stepStatus,
}: {
  readonly outputs: readonly OutputActivity[];
  readonly environmentId: EnvironmentId;
  readonly stepStatus: TaskProgressStatus;
}) {
  const gt = useGT();
  const [selectedId, setSelectedId] = useState(() => outputs.at(-1)?.id);
  const found = outputs.findIndex((item) => item.id === selectedId);
  const index = found === -1 ? outputs.length - 1 : found;
  const item = outputs[index];
  if (!item) return null;
  const previous = outputs[index - 1];
  const next = outputs[index + 1];
  const summary = <ActivitySummary item={item} stepStatus={stepStatus} />;
  return (
    <div className="ms-5 mt-1 space-y-1 border-s border-border ps-2">
      {outputs.length > 1 ? (
        <div className="flex min-w-0 items-center gap-2">
          <InlineButton
            aria-label={gt("Previous activity")}
            disabled={!previous}
            onClick={() => previous && setSelectedId(previous.id)}
          >
            <ChevronLeftIcon aria-hidden />
          </InlineButton>
          <span className="shrink-0">
            {index + 1}/{outputs.length}
          </span>
          <InlineButton
            aria-label={gt("Next activity")}
            disabled={!next}
            onClick={() => next && setSelectedId(next.id)}
          >
            <ChevronRightIcon aria-hidden />
          </InlineButton>
          {summary}
        </div>
      ) : (
        summary
      )}
      <ActivityOutput item={item} environmentId={environmentId} />
    </div>
  );
}

function ProgressStep({
  step,
  status,
  activities,
  environmentId,
}: {
  readonly step: TaskProgress["steps"][number];
  readonly status: TaskProgressStatus;
  readonly activities: readonly Activity[];
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const outputs = activities.filter(hasActivityOutput);
  const latest = activities.at(-1);
  const result = latest && step.status === "completed" ? completedResult(latest) : null;
  const row = (
    <>
      <ProgressMark status={status} />
      <span
        className={cn(
          "min-w-0 flex-1 text-start [overflow-wrap:anywhere]",
          step.status === "running" && "font-medium text-foreground",
        )}
      >
        {containsActivityCredential(step.text) ? gt("Sensitive activity") : step.text}
      </span>
      {step.status === "pending" ? (
        <span className="shrink-0">{gt("Not started")}</span>
      ) : (
        <ProgressStatus status={status} />
      )}
    </>
  );
  return (
    <li>
      <Collapsible open={open} onOpenChange={setOpen}>
        {outputs.length ? (
          <CollapsibleTrigger className="group flex w-full items-baseline gap-2 rounded-sm py-1 hover:bg-accent/45">
            {row}
            <ChevronDownIcon
              aria-hidden
              className="size-3 shrink-0 group-data-panel-open:rotate-180"
            />
          </CollapsibleTrigger>
        ) : (
          <div className="flex items-baseline gap-2 py-1 pe-5">{row}</div>
        )}
        {latest && (!open || outputs.length === 0) && (
          <div className="ms-5">
            {result ? (
              <p className="truncate">{result}</p>
            ) : (
              <ActivitySummary item={latest} stepStatus={status} />
            )}
          </div>
        )}
        {outputs.length > 0 && (
          <CollapsiblePanel animate={false}>
            <StepOutputs outputs={outputs} environmentId={environmentId} stepStatus={status} />
          </CollapsiblePanel>
        )}
      </Collapsible>
    </li>
  );
}

function EarlierActivity({
  environmentId,
  work,
}: {
  readonly environmentId: EnvironmentId;
  readonly work: TaskProgressDeferredWork;
}) {
  const gt = useGT();
  const { load, loading, error } = useTaskProgressWorkHistory(environmentId, work);
  return (
    <InlineButton disabled={loading} onClick={load}>
      {error ?? (loading ? gt("Loading work history") : gt("Load earlier activity"))}
    </InlineButton>
  );
}

function TaskProgressSteps({
  progress,
  activeStepStatus,
  environmentId,
}: {
  readonly progress: TaskProgress;
  readonly activeStepStatus: TaskProgressStatus;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const renderStep = (step: TaskProgress["steps"][number]) => (
    <ProgressStep
      key={step.id}
      step={step}
      status={step.status === "running" ? activeStepStatus : step.status}
      activities={progress.stepActivities.get(step.id) ?? []}
      environmentId={environmentId}
    />
  );
  const done = progress.steps.filter((step) => step.status === "completed");
  return (
    <>
      {done.length > 0 && (
        <details className="text-muted-foreground">
          <summary className="cursor-pointer">
            {gt("Completed steps")} · {done.length}
          </summary>
          <ol className="mt-1.5 space-y-1.5">{done.map(renderStep)}</ol>
        </details>
      )}
      <ol className="space-y-1.5">
        {progress.steps.filter((step) => step.status !== "completed").map(renderStep)}
      </ol>
    </>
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
  const { steps, subagents, experts, status, waitingForApproval } = progress;
  const [open, setOpen] = useState(false);
  const activeStep = steps.find((step) => step.status === "running");
  const headlineStep =
    activeStep ?? steps.find((step) => step.status === "pending") ?? steps.at(-1);
  const completed = steps.filter((step) => step.status === "completed").length;
  const activeStepStatus = progress.previousPlan
    ? "idle"
    : waitingForApproval
      ? "waiting"
      : status === "completed"
        ? subagents.some((child) => isTaskInProgress(child.status))
          ? "waiting"
          : "idle"
        : (status ?? "pending");
  const hasDelegations = subagents.length > 0 || experts.length > 0;
  const hasDetails = steps.length > 0 || hasDelegations;
  const showStatus =
    waitingForApproval || (status !== null && status !== "running" && status !== "completed");
  if (!hasDetails && !progress.activity && !progress.phase && !waitingForApproval) return null;
  const activeExpert = experts.find((expert) => expert.id === progress.activity?.id);
  const delegation = subagents.find((child) => isTaskInProgress(child.status)) ?? subagents[0];
  const expertTitleCounts = new Map<string | null, number>();
  for (const expert of experts) {
    expertTitleCounts.set(expert.title, (expertTitleCounts.get(expert.title) ?? 0) + 1);
  }
  const showPlanHeading = open && headlineStep !== undefined;
  let headline: ReactNode = showPlanHeading
    ? gt("Task progress")
    : headlineStep &&
      (containsActivityCredential(headlineStep.text)
        ? gt("Sensitive activity")
        : headlineStep.text);
  if (progress.previousPlan)
    headline = open ? (
      gt("Previous plan")
    ) : (
      <>
        {gt("Previous plan")} · {headline}
      </>
    );
  if (!headline) {
    if (activeExpert) headline = <ExpertTitle title={activeExpert.title} />;
    else if (progress.phase && progress.activity?.status !== "running")
      headline = <ChildPhase phase={progress.phase} />;
    else if (progress.activity) headline = <ActivitySummary item={progress.activity} current />;
    else if (delegation)
      headline = formatSubagentDisplayTitle(
        delegation.title && !containsActivityCredential(delegation.title)
          ? delegation.title
          : gt("Subagent"),
      );
    else if (experts[0]) headline = <ExpertTitle title={experts[0].title} />;
    else headline = gt("Waiting for approval");
  }
  const isPastAttempt = (task: { readonly status: TaskProgressStatus }) =>
    task.status === "failed" || task.status === "interrupted" || task.status === "cancelled";
  const pastChildren = subagents.filter(isPastAttempt);
  const pastExperts = experts.filter(isPastAttempt);
  const attempts = pastChildren.length + pastExperts.length;
  const renderChild = (child: OrchestrationV2Subagent) => (
    <ChildProgress
      key={child.id}
      child={child}
      environmentId={environmentId}
      onOpenThread={onOpenThread}
    />
  );
  const renderExpert = (expert: TaskProgress["experts"][number], index: number) => (
    <DelegatedProgressRow
      key={expert.id}
      title={<ExpertTitle title={expert.title} />}
      status={expert.status}
      detail={[
        (expertTitleCounts.get(expert.title) ?? 0) > 1 &&
          gt("Task {number}", { number: index + 1 }),
        expert.model !== expert.title && expert.model,
        expert.activity,
      ]
        .filter(Boolean)
        .join(" · ")}
    />
  );
  const header = (
    <>
      <ListChecksIcon aria-hidden className="size-4 shrink-0" />
      {hasDetails && !showPlanHeading && <span className="sr-only">{gt("Task progress")}</span>}
      <span className="min-w-0 truncate text-start font-medium text-foreground">{headline}</span>
      {headlineStep && (
        <span className="shrink-0">
          · {gt("Completed {completed}/{total}", { completed, total: steps.length })}
        </span>
      )}
      {!open &&
        headlineStep &&
        delegation &&
        isTaskInProgress(delegation.status) &&
        delegation.title &&
        !containsActivityCredential(delegation.title) && (
          <span className="min-w-0 truncate">{formatSubagentDisplayTitle(delegation.title)}</span>
        )}
      {showStatus && <ProgressStatus status={status} waitingForApproval={waitingForApproval} />}
    </>
  );
  const headerClassName = "flex w-full min-w-0 items-center gap-2.5 px-3 py-2.5";
  return (
    <div className="chat-content-lane pb-2" data-testid="task-progress">
      <div className="rounded-lg border border-border/75 bg-card text-xs text-muted-foreground">
        <Collapsible open={open} onOpenChange={setOpen}>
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
                className="ms-auto size-3.5 shrink-0 group-data-panel-open:rotate-180"
              />
            </CollapsibleTrigger>
          ) : (
            <div className={headerClassName}>{header}</div>
          )}
          {hasDetails && (
            <CollapsiblePanel animate={false}>
              <div className="space-y-3 border-t border-border/65 px-3 py-2.5">
                {steps.length > 0 && progress.phase && <ChildPhase phase={progress.phase} />}
                {open && steps.length > 0 && (
                  <TaskProgressSteps
                    progress={progress}
                    activeStepStatus={activeStepStatus}
                    environmentId={environmentId}
                  />
                )}
                {progress.deferredWork?.anchors.length ? (
                  <EarlierActivity environmentId={environmentId} work={progress.deferredWork} />
                ) : null}
                {hasDelegations && (
                  <div className="space-y-1.5">
                    <p className="font-medium text-foreground">{gt("Delegated tasks")}</p>
                    <ul className="space-y-2">
                      {subagents.filter((child) => !isPastAttempt(child)).map(renderChild)}
                      {experts.map((expert, index) =>
                        isPastAttempt(expert) ? null : renderExpert(expert, index),
                      )}
                    </ul>
                    {attempts > 0 && (
                      <details>
                        <summary className="cursor-pointer">
                          {gt("Attempts")} · {attempts}
                        </summary>
                        <ul className="mt-2 space-y-2">
                          {pastChildren.map(renderChild)}
                          {experts.map((expert, index) =>
                            isPastAttempt(expert) ? renderExpert(expert, index) : null,
                          )}
                        </ul>
                      </details>
                    )}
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
