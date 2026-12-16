import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@coop-code/client-runtime/environment";
import {
  EnvironmentId,
  IssueTrackerKind,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  PlanId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  WS_METHODS,
  type IssueDetail,
  type IssueRef,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2Subagent,
  type ThreadIssueLink,
} from "@coop-code/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@coop-code/contracts/settings";
import {
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
} from "@coop-code/shared/keybindings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import * as layoutStorage from "~/components/sidebar/threadSidebarFusion.storage";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { TaskProgressCard } from "~/components/chat/TaskProgressCard";
import { attachTimelineViewport } from "~/components/chat/timelineViewport";
import type { Activity } from "~/components/chat/taskProgress.logic";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { selectThreadDiffPanelSelection, useDiffPanelStore } from "~/diffPanelStore";
import { __setClientSettingsForTests, persistClientSettingsPatch } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { environmentContextRecord } from "~/lib/composerContextRecords";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { usePromptStashStore } from "~/promptStashStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "~/state/threads";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerAssetUrls,
  answerRpc,
  assistantItem,
  dispatchedCommands,
  emitThreadEvent,
  hasPendingAssetUrl,
  installFakeEnvironment,
  isThreadSubscribed,
  rejectPendingCommand,
  runningRun,
  threadWithHistory,
  threadWithQuestion,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../test/render";

it("projects live task progress into the parent and opens the child's own checklist", async () => {
  const parent = threadWithHistory("progress-parent", 1);
  const child = threadWithHistory("progress-child", 1);
  const parentRun = runningRun(parent.id, parent.runs[0]!.id, 1, parent.runs[0]!.userMessageId);
  const childRun = runningRun(child.id, child.runs[0]!.id, 1, child.runs[0]!.userMessageId);
  const startedAt = parentRun.requestedAt;
  const nodeId = NodeId.make("progress-root");
  const childAgent: OrchestrationV2Subagent = {
    id: NodeId.make("progress-child-agent"),
    threadId: parent.id,
    runId: parentRun.id,
    parentNodeId: nodeId,
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: parentRun.providerInstanceId,
    providerThreadId: null,
    childThreadId: child.id,
    nativeTaskRef: null,
    prompt: "Inspect dependencies",
    title: "Dependency audit",
    model: null,
    status: "running",
    result: null,
    startedAt,
    completedAt: null,
    updatedAt: startedAt,
  };
  using _environment = installFakeEnvironment([
    { ...parent, runs: [{ ...parentRun, rootNodeId: nodeId }] },
    { ...child, runs: [childRun] },
  ]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const card = page.getByTestId("task-progress");
  await vi.waitFor(() => expect(isThreadSubscribed(parent.id)).toBe(true));
  await expect.element(card).not.toBeInTheDocument();
  await emitThreadEvent(parent.id, {
    type: "turn-item.updated",
    payload: {
      ...assistantItem(parent.id, parentRun.id, "progress-search", 6, ""),
      type: "web_search",
      patterns: ["workspace dependency policy"],
    },
  });
  await expect.element(card.getByText(/Web search.*workspace dependency policy/)).toBeVisible();
  const command = {
    ...assistantItem(parent.id, parentRun.id, "progress-command", 8, ""),
    type: "command_execution" as const,
    input: "vp test run",
    status: "running" as const,
    completedAt: null,
  };
  await emitThreadEvent(parent.id, { type: "turn-item.updated", payload: command });
  await expect.element(card.getByText(/Running .*vp test run/)).toBeVisible();
  const otherCommand = {
    ...command,
    id: TurnItemId.make("progress-other-command"),
    ordinal: command.ordinal + 1,
    input: "pnpm lint",
    status: "completed" as const,
    exitCode: 1,
    completedAt: startedAt,
  };
  await emitThreadEvent(parent.id, { type: "turn-item.updated", payload: otherCommand });
  await expect.element(card.getByText(/Running .*vp test run/)).toBeVisible();
  const planNode = NodeId.make("progress-plan-node");
  const readNode = NodeId.make("progress-read-node");
  const editNode = NodeId.make("progress-edit-node");
  for (const [id, kind] of [
    [planNode, "todo_list"],
    [readNode, "tool_call"],
    [editNode, "tool_call"],
  ] as const) {
    await emitThreadEvent(parent.id, {
      type: "node.updated",
      payload: {
        id,
        threadId: parent.id,
        runId: parentRun.id,
        parentNodeId: nodeId,
        rootNodeId: nodeId,
        kind,
        status: "completed",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt: startedAt,
      },
    });
  }
  const parentPlan: OrchestrationV2PlanArtifact = {
    id: PlanId.make("progress-parent-plan"),
    kind: "todo_list",
    threadId: parent.id,
    runId: parentRun.id,
    nodeId: planNode,
    status: "active",
    steps: [
      {
        id: "inspect",
        text: "Inspect workspace",
        status: "running",
        durationAnchorAt: DateTime.formatIso(startedAt),
      },
      { id: "check", text: "Run verification", status: "pending" },
    ],
  };
  await emitThreadEvent(parent.id, { type: "plan.updated", payload: parentPlan });
  await emitThreadEvent(parent.id, {
    type: "turn-item.updated",
    payload: {
      ...assistantItem(parent.id, parentRun.id, "progress-todo", 10, ""),
      nodeId: planNode,
      type: "todo_list",
      planId: parentPlan.id,
      steps: parentPlan.steps,
    },
  });
  await emitThreadEvent(parent.id, { type: "subagent.updated", payload: childAgent });
  for (const [ordinal, title] of [
    "Compare dependency sources",
    "Review license changes",
  ].entries()) {
    await emitThreadEvent(parent.id, {
      type: "turn-item.updated",
      payload: {
        ...assistantItem(parent.id, parentRun.id, `progress-expert-${ordinal}`, 14 + ordinal, ""),
        type: "dynamic_tool",
        toolName: "expert_api_activity",
        title: "API delegation",
        expertTitle: title,
        expertModel: "example-model",
        input: "reasoning_delta",
        output: "private fixture reasoning",
      },
    });
  }
  await emitThreadEvent(parent.id, {
    type: "subagent.updated",
    payload: {
      ...childAgent,
      id: NodeId.make("progress-second-agent"),
      childThreadId: null,
      title: "Documentation review",
      status: "waiting",
      progress: "Waiting for reference material",
    },
  });
  const trigger = card.getByRole("button", { name: /Task progress/ });
  await expect.element(trigger.getByText("Inspect workspace", { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(trigger.element().textContent).toContain("Completed 0/2"));
  const verification = {
    ...command,
    id: TurnItemId.make("progress-verify"),
    ordinal: 11,
    nodeId: planNode,
    parentItemId: TurnItemId.make("progress-todo"),
    status: "completed" as const,
    exitCode: 0,
    startedAt: DateTime.add(startedAt, { milliseconds: 100 }),
    completedAt: DateTime.add(startedAt, { milliseconds: 500 }),
    updatedAt: DateTime.add(startedAt, { milliseconds: 500 }),
  };
  await emitThreadEvent(parent.id, {
    type: "turn-item.updated",
    payload: { ...verification, output: "Verified all dependencies" },
  });
  const read = {
    ...assistantItem(parent.id, parentRun.id, "progress-read", 12, ""),
    nodeId: readNode,
    type: "dynamic_tool" as const,
    toolName: "Read",
    input: { path: "lockfile", privateContext: "private fixture argument" },
    outputOmitted: true,
    startedAt: DateTime.add(startedAt, { seconds: 1 }),
    updatedAt: DateTime.add(startedAt, { seconds: 1 }),
    completedAt: DateTime.add(startedAt, { seconds: 1 }),
  };
  await emitThreadEvent(parent.id, { type: "turn-item.updated", payload: read });
  const edit = {
    ...assistantItem(parent.id, parentRun.id, "progress-edit", 13, ""),
    nodeId: editNode,
    type: "file_change" as const,
    fileName: "dependencies.ts",
    startedAt: DateTime.add(startedAt, { seconds: 2 }),
    updatedAt: DateTime.add(startedAt, { seconds: 3 }),
    completedAt: DateTime.add(startedAt, { seconds: 3 }),
    additions: 1,
  };
  await emitThreadEvent(parent.id, { type: "turn-item.updated", payload: edit });
  const reads: TurnItemId[] = [];
  const syntheticCredential = "glpat-" + "x".repeat(20);
  using _detail = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getTurnItem,
    (input: { itemId: TurnItemId }) => {
      reads.push(input.itemId);
      if (input.itemId === verification.id) {
        return Effect.succeed({
          item: { ...verification, output: `Verified all dependencies\n${syntheticCredential}` },
        });
      }
      return Effect.succeed({
        item:
          input.itemId === read.id
            ? {
                ...read,
                outputOmitted: false,
                output: [
                  { type: "inputText", text: "3 pinned dependencies" },
                  { type: "inputImage", imageUrl: "private fixture metadata" },
                ],
              }
            : { ...edit, diffStr: "+export const dependencyCount = 3;" },
      });
    },
  );
  await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
  await trigger.click();
  await expect.element(trigger.getByText("Task progress", { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(isThreadSubscribed(child.id)).toBe(true));
  await emitThreadEvent(child.id, {
    type: "turn-item.updated",
    payload: {
      ...assistantItem(child.id, childRun.id, "child-read", 5, ""),
      type: "file_search",
      status: "running",
      pattern: "child-package.json",
    },
  });
  await expect.element(card.getByText(/child-package.json/)).toBeVisible();
  await expect.element(trigger.getByText("Inspect workspace")).not.toBeInTheDocument();
  await expect.element(card.getByText("Run verification", { exact: true })).toBeVisible();
  await expect
    .element(card.getByRole("button", { name: "Load earlier activity" }))
    .not.toBeInTheDocument();
  const step = card.getByRole("button", { name: /Inspect workspace.*Running/ });
  await card.getByText("Completed delegated tasks · 2", { exact: true }).click();
  for (const title of ["Compare dependency sources", "Review license changes"]) {
    const expert = card.getByRole("listitem").filter({ hasText: title });
    await vi.waitFor(() => expect(expert.element().textContent).toContain("example-model"));
  }
  await expect.element(card.getByText(/Task [12]/)).not.toBeInTheDocument();
  await expect.element(step).toHaveAttribute("aria-expanded", "false");
  await expect.element(card.getByText("Done · Changed dependencies.ts")).toBeVisible();
  expect(reads).toEqual([]);
  await step.click();
  await expect.element(card.getByText("+export const dependencyCount = 3;")).toBeVisible();
  expect(reads).toEqual([edit.id]);
  await card.getByRole("button", { name: "Previous activity" }).click();
  await expect.element(card.getByText("3 pinned dependencies")).toBeVisible();
  expect(reads).toEqual([edit.id, read.id]);
  await expect.element(card.getByText(/private fixture/)).not.toBeInTheDocument();
  await card.getByRole("button", { name: "Previous activity" }).click();
  await expect.element(card.getByText("Verified all dependencies")).toBeVisible();
  await emitThreadEvent(parent.id, {
    type: "turn-item.updated",
    payload: {
      ...verification,
      updatedAt: DateTime.add(startedAt, { seconds: 4 }),
      outputOmitted: true,
    },
  });
  await expect.element(card.getByText("Sensitive output hidden")).toBeVisible();
  await expect.element(card.getByText(new RegExp(syntheticCredential))).not.toBeInTheDocument();
  await act(() =>
    persistClientSettingsPatch({ toolCallVisibility: "hideAll" }, () => Promise.resolve()),
  );
  await expect.element(card.getByText("Sensitive output hidden")).not.toBeInTheDocument();
  await expect.element(step).not.toBeInTheDocument();
  await expect.element(card.getByText("Inspect workspace", { exact: true }).last()).toBeVisible();
  expect(reads).toEqual([edit.id, read.id, verification.id]);
  await expect.element(card.getByText("Waiting for reference material")).toBeVisible();
  const childButton = card.getByRole("button", { name: "Dependency audit" });
  await expect.element(childButton).toBeVisible();
  await vi.waitFor(() => expect(isThreadSubscribed(child.id)).toBe(true));
  await emitThreadEvent(child.id, {
    type: "plan.updated",
    payload: {
      ...parentPlan,
      id: PlanId.make("progress-child-plan"),
      threadId: child.id,
      runId: childRun.id,
      steps: [{ id: "deps", text: "Compare dependency versions", status: "running" }],
    },
  });
  await expect.element(card.getByText("Compare dependency versions")).toBeVisible();
  await emitThreadEvent(parent.id, {
    type: "subagent.updated",
    payload: {
      ...childAgent,
      connectionRetry: { attempt: 3, maxAttempts: null, retryDelayMs: 12000 },
    },
  });
  await expect.element(card.getByText("Connection interrupted. Retry 3 in 12s.")).toBeVisible();
  await emitThreadEvent(parent.id, { type: "subagent.updated", payload: childAgent });
  await expect.element(card.getByText("Compare dependency versions")).toBeVisible();
  await childButton.click();
  await expect
    .element(card.getByRole("button", { name: /Task progress.*Compare dependency versions/ }))
    .toBeVisible();
  await expect.element(card.getByText(/vp test run/)).not.toBeInTheDocument();
  await expect.element(card.getByText("Run verification", { exact: true })).not.toBeInTheDocument();
  await emitThreadEvent(child.id, {
    type: "run.updated",
    payload: {
      ...childRun,
      status: "interrupted",
      completedAt: startedAt,
    },
  });
  const stopped = card.getByRole("button", { name: /Compare dependency versions.*Stopped/ });
  await stopped.click();
  await expect.element(card.getByRole("listitem").getByText("Stopped")).toBeVisible();
});

it("shows a short recorded step result before opening the command", async () => {
  const thread = threadWithHistory("result-summary", 1);
  const command = {
    ...assistantItem(thread.id, thread.runs[0]!.id, "test-command", 2, ""),
    type: "command_execution" as const,
    input: "vp test filters",
    output: "3 checks passed\n",
  };
  const log = {
    ...command,
    id: TurnItemId.make("long-output"),
    input: "git status",
    output: "first log line\nsecond log line",
  };
  const hidden = {
    ...command,
    id: TurnItemId.make("protected"),
    input: "read config",
    output: "4 checks passed with glpat-" + "s".repeat(20),
  };
  const lastSeen = {
    ...command,
    id: TurnItemId.make("last-seen"),
    input: "",
    status: "running" as const,
    completedAt: null,
    output: "",
  };
  const read = {
    ...assistantItem(thread.id, thread.runs[0]!.id, "read-config", 3, ""),
    type: "dynamic_tool" as const,
    toolName: "Read",
    title: "Reading configuration",
    input: { path: "settings.json" },
    output: "configuration contents",
  };
  await using screen = await render(
    <TaskProgressCard
      environmentId={ENVIRONMENT_ID}
      onOpenThread={() => {}}
      progress={{
        activity: null,
        approvalDetail: null,
        status: "running",
        waitingForApproval: false,
        deferredWork: { threadId: thread.id, anchors: [{ id: "older-checks", cursor: "page-1" }] },
        experts: [],
        subagents: [],
        steps: [
          { id: "tests", text: "Check filters", status: "completed" },
          { id: "log", text: "Check workspace", status: "completed" },
          { id: "config", text: "Check configuration", status: "completed" },
          { id: "snapshot", text: "Inspect snapshot", status: "completed" },
          { id: "report", text: "Report results", status: "pending" },
        ],
        stepActivities: new Map<string, readonly Activity[]>([
          ["tests", [command]],
          ["log", [log]],
          ["config", [hidden]],
          ["snapshot", [read, lastSeen]],
        ]),
      }}
    />,
  );
  await screen.getByRole("button", { name: /Task progress/ }).click();
  await expect.element(screen.getByRole("button", { name: "Load earlier activity" })).toBeVisible();
  await expect.element(screen.getByText("Not started")).toBeVisible();
  await screen.getByText(/Completed steps/).click();
  await expect.element(screen.getByText("3 checks passed")).toBeVisible();
  const snapshot = screen.getByRole("listitem").filter({ hasText: "Inspect snapshot" });
  await expect.element(snapshot.getByText("Activity · Command", { exact: true })).toBeVisible();
  await snapshot.getByRole("button").click();
  await expect.element(snapshot.getByText("Activity · Command", { exact: true })).toBeVisible();
  await snapshot.getByRole("button", { name: "Previous activity" }).click();
  await expect.element(snapshot.getByText("Done · Read · settings.json")).toBeVisible();
  await expect
    .element(screen.getByText(/vp test filters|first log line|glpat-/))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: /Check filters/ }).click();
  await expect.element(screen.getByText(/vp test filters/)).toBeVisible();
});

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

vi.mock("~/components/sidebar/threadSidebarFusion.storage", { spy: true });

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("opens a linked Linear issue from an inactive thread's sidebar badge", async () => {
  using _layout = vi.spyOn(layoutStorage, "readSidebarLayoutMode").mockReturnValue("status_stream");
  appAtomRegistry.reset();
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const first = threadWithHistory("issue-first", 1);
  const linked = threadWithHistory("issue-linked", 1);
  const issueRef = {
    projectId: PROJECT_ID,
    tracker: IssueTrackerKind.make("linear"),
    host: "linear.app",
    scope: "WEB",
    key: "WEB-123",
  } satisfies IssueRef;
  const issue: ThreadIssueLink = {
    ...issueRef,
    url: "https://linear.app/example/issue/WEB-123/add-keyboard-support",
    source: "manual",
    linkedAt: "2026-01-01T00:00:00.000Z",
    displayKey: issueRef.key,
    title: "Add keyboard support",
  };
  const completed = {
    ...issue,
    key: "WEB-124",
    displayKey: "WEB-124",
    url: "https://linear.app/example/issue/WEB-124/keep-tabs-visible",
    title: "Keep tabs visible",
  };
  const grouped = threadWithHistory("issue-grouped", 1);
  using _environment = installFakeEnvironment([
    first,
    { ...linked, issues: [issue] },
    { ...grouped, issues: [completed, issue] },
  ]);
  const liveTitle = "Add keyboard shortcuts to the sidebar";
  using _detail = answerRpc(WS_METHODS.issuesDetail, (input: IssueRef) => {
    const isCompleted = input.key === completed.key;
    expect(input).toEqual({ ...issueRef, key: isCompleted ? completed.key : issue.key });
    return Effect.succeed({
      ...(isCompleted ? completed : issue),
      title: isCompleted ? completed.title : liveTitle,
      author: { login: "sam", name: null, avatarUrl: null },
      state: isCompleted
        ? { category: "closed", closeReason: "completed", name: "Done" }
        : { category: "open", name: "Open" },
      createdAt: issue.linkedAt,
      updatedAt: issue.linkedAt,
      closedAt: null,
      assignees: [],
      labels: [],
      commentCount: 3,
      projectTitle: "render",
      writable: false,
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        labels: false,
        assignees: false,
        reactions: false,
        templates: false,
        linkedPullRequests: false,
        events: false,
        search: false,
      },
      viewerPermissions: {
        setState: false,
        comment: false,
        edit: false,
        labels: false,
        assignees: false,
      },
      states: [],
      viewer: null,
      body: "",
      comments: [],
      commentsCursor: null,
      events: [],
      linkedPullRequests: [],
    } satisfies IssueDetail);
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const badge = page.getByRole("button", {
    name: `Issue ${issue.displayKey}: ${issue.title}, Open`,
  });
  await expect.element(badge).toBeVisible();
  expect(badge.element().querySelector("svg")).toHaveClass(/text-emerald-accent/);
  const groupedBadge = page.getByRole("button", { name: "2 linked issues" });
  await vi.waitFor(() =>
    expect(groupedBadge.element().querySelector("svg")).toHaveClass(/text-emerald-accent/),
  );
  await userEvent.hover(badge);
  const issueName = `Issue ${issue.displayKey}: ${liveTitle}`;
  const previewLink = page.getByRole("link", { name: issueName });
  await userEvent.hover(previewLink.getByText("sam", { exact: true }));
  await expect.element(previewLink).toBeVisible();
  const contextMenu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  await act(() => previewLink.element().dispatchEvent(contextMenu));
  expect(contextMenu.defaultPrevented).toBe(false);
  await userEvent.click(badge);
  const issueRow = page
    .getByRole("region", { name: "Linked issues" })
    .getByRole("link", { name: issueName });
  await expect.element(issueRow.getByRole("img", { name: "Open" })).toBeVisible();
  await expect.element(issueRow.getByRole("img", { name: "3 comments" })).toBeVisible();
  await expect.element(issueRow.getByRole("img", { name: "Linear" })).toBeVisible();
  await expect.element(issueRow.getByText(issue.scope, { exact: true })).toBeVisible();
  await userEvent.click(issueRow);
  expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${linked.id}`);
  await expect.element(page.getByRole("heading", { name: liveTitle })).toBeVisible();
  await act(() => useRightPanelStore.getState().close(scopeThreadRef(ENVIRONMENT_ID, linked.id)));
  await userEvent.click(page.getByRole("button", { name: "Toggle thread details panel" }));
  await expect
    .element(
      page.getByLabelText("Thread details", { exact: true }).getByRole("link", {
        name: issueName,
        exact: true,
      }),
    )
    .toBeVisible();
});

it("a machine chip stashed in one thread restores with its machine in another", async () => {
  const other = threadWithHistory("thread-stash-restore", 1);
  const asking = threadWithQuestion("thread-stash-question", "Which file should change?");
  using _environment = installFakeEnvironment([other, asking]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-stash-machine");
  const machine = environmentContextRecord(EnvironmentId.make("environment-build"), "Build box");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-stash-machine"),
  });
  drafts.setPrompt(draftId, "Deploy on ");
  drafts.addEnvironmentContexts(draftId, [machine]);
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  const pressStashShortcut = async () => {
    await userEvent.click(editor);
    await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  };
  await vi.waitFor(() => expect(editor.element().textContent).toContain("Deploy on"));
  // A draft can't stash until the shell snapshot lists its project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await pressStashShortcut();
  await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toHaveLength(1));

  // An answer carries no machines, so an open question refuses the restore and keeps the entry.
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${asking.id}` });
  await expect.element(page.getByText("Which file should change?")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: /^Stashed prompts/ }));
  await userEvent.click(page.getByRole("button", { name: /^Restore stashed prompt/ }));
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Stashed machines can't go in an answer"),
  );
  expect(usePromptStashStore.getState().entries).toHaveLength(1);

  await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await expect.element(page.getByText("Answer 0 for thread-stash-restore.")).toBeVisible();
  await pressStashShortcut();

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Deploy on"));
  expect(
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, other.id))
      ?.environmentContexts,
  ).toEqual([machine]);
  expect(
    useComposerDraftStore.getState().getComposerDraft(draftId)?.environmentContexts ?? [],
  ).toEqual([]);
});

it("a question that opens while a stashed file is checked keeps a machine stash", async () => {
  const thread = threadWithHistory("thread-stash-late-question", 1);
  const asking = threadWithQuestion("thread-stash-late-question", "Which file should change?");
  const [request] = asking.runtimeRequests ?? [];
  const question = asking.items.at(-1);
  if (!request || !question) throw new Error("threadWithQuestion has no question");
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  usePromptStashStore.getState().stashEntry({
    id: "stash-late-question",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Deploy on ",
    attachments: [],
    files: [
      {
        id: "file-notes",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        attachmentId: "attachment-notes",
        environmentId: ENVIRONMENT_ID,
      },
    ],
    droppedImageNames: [],
    records: [environmentContextRecord(EnvironmentId.make("environment-build"), "Build box")],
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for thread-stash-late-question.")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: /^Stashed prompts/ }));
  await userEvent.click(page.getByRole("button", { name: /^Restore stashed prompt/ }));

  // The question opens while the restore still waits on the server's file check.
  await vi.waitFor(() => expect(hasPendingAssetUrl()).toBe(true));
  await emitThreadEvent(thread.id, { type: "turn-item.updated", payload: question });
  await emitThreadEvent(thread.id, { type: "runtime-request.updated", payload: request });
  const prompt = page.getByText("Which file should change?", { exact: true });
  await expect.element(prompt).toBeVisible();
  expect(prompt.element().closest("[data-chat-composer-form]")).toBeNull();
  const userMessage = page.getByText("thread-stash-late-question: question 0", { exact: true });
  expect(userMessage.element().compareDocumentPosition(prompt.element())).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  await answerAssetUrls();

  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Stashed machines can't go in an answer"),
  );
  expect(usePromptStashStore.getState().entries).toHaveLength(1);
  usePromptStashStore.getState().takeEntry("stash-late-question");
  const option = page.getByRole("button", { name: /Continue.*Resume work/ });
  await option.click();
  await expect.element(option).toHaveAttribute("aria-pressed", "true");
});

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

it("an interrupted image-only first send of a new thread says it may not have been sent", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-image-only-interrupted");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-image-only-interrupted"),
    });
  // A dropped connection interrupts a new thread's launch, which is not resent.
  using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  // The send needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  await userEvent.keyboard("next draft");
  await expect.element(editor).toHaveTextContent("next draft");
  launch.release();

  await expect.element(page.getByText("Message may not have been sent")).toBeVisible();
  await expect.element(editor).toHaveTextContent("next draft");
  // With no text there is nothing to copy.
  expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
});

it("opens the thread actions menu for an older settled thread the shell leaves out", async () => {
  const thread = { ...threadWithHistory("older-settled", 1), olderSettled: true as const };
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("older-settled: question 0")).toBeVisible();

  await page.getByRole("button", { name: `Thread actions for ${thread.title}` }).click();
  // Without a bound the poll runs to the test deadline and reports a bare timeout.
  await expect
    .element(page.getByRole("menuitem", { name: "Rename thread" }), { timeout: 5_000 })
    .toBeVisible();
});

it("opens presets from chat and reaches Appearance through General settings", async () => {
  appAtomRegistry.reset();
  using _registry = { [Symbol.dispose]: () => appAtomRegistry.reset() };
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = stylesheet;
  using _style = { [Symbol.dispose]: () => style.remove() };
  const thread = threadWithHistory("preset-navigation", 1);
  using _environment = installFakeEnvironment([thread], {
    settings: {
      agentPresets: [
        {
          id: "review",
          name: "Code Review",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          readOnly: true,
          maxContextTokens: null,
          maxTurnsFallback: 15,
          instructions: "",
        },
      ],
    },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect
    .element(
      page.getByText(
        "Ask anything. @ files, $ skills, / commands, & choose a model, * use a preset",
        { exact: true },
      ),
    )
    .toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await userEvent.keyboard("*rev");
  const menu = page.getByRole("listbox", { name: "Agent presets" });
  await expect
    .element(menu.getByText("*Code Review", { exact: true }))
    .toHaveTextContent("*Code Review");
  await expect.element(page.getByRole("option", { name: /Code Review/ })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(editor.getByText("*Code Review", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Presets", exact: true }).click();
  await expect
    .element(page.getByRole("heading", { name: "Agent presets", exact: true }))
    .toBeVisible();
  expect(router.state.location.pathname).toBe("/settings/presets");
  await page.getByRole("button", { name: "General & appearance", exact: true }).click();
  await page.getByRole("link", { name: "Appearance", exact: true }).click();
  await expect.element(page.getByRole("heading", { name: "Interface", exact: true })).toBeVisible();
  expect(router.state.location.pathname).toBe("/settings/appearance");
});

it("retains each thread's diff selection when returning from another thread or Settings", async () => {
  const a = threadWithHistory("diff-selection-a", 1);
  const b = threadWithHistory("diff-selection-b", 1);
  using _environment = installFakeEnvironment([a, b]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const aRef = scopeThreadRef(ENVIRONMENT_ID, a.id);
  const bRef = scopeThreadRef(ENVIRONMENT_ID, b.id);
  useRightPanelStore.getState().open(aRef, "diff");
  useRightPanelStore.getState().open(bRef, "diff");
  useDiffPanelStore.getState().selectBranchBaseRef(bRef, "origin/release");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${a.id}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  await act(() => useDiffPanelStore.getState().selectGitScope(aRef, "unstaged"));

  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: b.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${b.id}.`)).toBeVisible();
  expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, bRef)).toEqual({
    kind: "branch",
    baseRef: "origin/release",
  });
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: a.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, aRef)).toEqual({
    kind: "unstaged",
  });

  await act(() => useDiffPanelStore.getState().selectTurn(aRef, a.runs[0]!.id));
  await act(() => router.navigate({ to: "/settings/general" }));
  await expect
    .element(page.getByRole("heading", { name: "Time format", exact: true }))
    .toBeVisible();
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: a.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  expect(
    selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, aRef),
  ).toMatchObject({
    kind: "turn",
    turnId: a.runs[0]!.id,
  });
});

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeInTheDocument();
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Check"));
  expect(editor.element().textContent).not.toContain("[package.json](package.json)");
  await expect.element(chip).toBeVisible();
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect(editor.element().textContent).toContain("Next draft");
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("opening a thread or returning to the window on a touch tablet does not focus the composer", async () => {
  const realMatchMedia = window.matchMedia.bind(window);
  using _touch = vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) => realMatchMedia(query === "(pointer: coarse)" ? "all" : query));
  const first = threadWithHistory("thread-29469-a", 1);
  const second = threadWithHistory("thread-29469-b", 1);
  using _environment = installFakeEnvironment([first, second]);
  // iPad Pro 11 in landscape: the desktop layout, above max-sm.
  await page.viewport(1194, 834);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const composer = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${first.id}.`)).toBeVisible();

  // Fake frames hold the next thread entry's focus frame until the test advances it.
  using _timers = fakeTimers();
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: second.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${second.id}.`)).toBeVisible();
  vi.advanceTimersToNextFrame();
  // Focusing the editor raises the on-screen keyboard, which shrinks the page on iPadOS.
  expect(document.activeElement).not.toBe(composer.element());

  // ChatView waits two frames after window focus before refocusing the composer.
  window.dispatchEvent(new FocusEvent("focus"));
  vi.advanceTimersToNextFrame();
  vi.advanceTimersToNextFrame();
  expect(document.activeElement).not.toBe(composer.element());
});

it("a mounted thread view lets go of the thread structures it has replaced", async () => {
  // Items are shared with the fixture, so a reopen's snapshot also carries the earlier updates.
  const history = threadWithHistory("updated", 3);
  const items = [...history.items];
  const updated = { ...history, items };
  const other = threadWithHistory("other", 3);
  using _environment = installFakeEnvironment([updated, other]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const open = async (threadId: ThreadId, text: string) => {
    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId },
      }),
    );
    await expect.element(page.getByText(text).first()).toBeVisible();
  };
  const structureAtom = environmentThreadDetails.quietThreadAtom(
    scopeThreadRef(ENVIRONMENT_ID, updated.id),
  );

  // Each round, a new answer arrives while the thread is shown, then the user switches away.
  const shown: Array<WeakRef<object>> = [];
  await open(other.id, "Answer 2 for other.");
  for (let round = 0; round < 6; round++) {
    await open(updated.id, round === 0 ? "Answer 2 for updated." : `Update ${round - 1}.`);
    const update = assistantItem(
      updated.id,
      RunId.make("updated-run-2"),
      `updated-update-${round}`,
      6 + round,
      `Update ${round}.`,
    );
    items.push(update);
    await act(() => emitThreadEvent(updated.id, { type: "turn-item.updated", payload: update }));
    await expect.element(page.getByText(`Update ${round}.`)).toBeVisible();
    shown.push(new WeakRef(appAtomRegistry.get(structureAtom)!.projection));
    await open(other.id, "Answer 2 for other.");
  }
  await cdp().send("HeapProfiler.collectGarbage");

  // The thread keeps its latest structure, and the timeline may remember the one before it.
  const kept = shown.slice(0, -2).flatMap((structure, round) => (structure.deref() ? [round] : []));
  expect(kept).toEqual([]);
});

it("keeps the chat column in place when wheeling over the composer", async () => {
  await page.viewport(1440, 900);
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const thread = threadWithHistory("composer-scroll", 60);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const composer = page.getByTestId("composer-editor");
  await expect.element(composer).toBeVisible();
  const editor = composer.element() as HTMLElement;
  const column = editor.closest<HTMLElement>("[data-chat-column]")!;
  // Reproduce content extending below the canvas without depending on a particular tool or panel.
  const overflow = document.createElement("div");
  overflow.style.cssText = "position:absolute;top:200%;height:1px;width:1px;pointer-events:none";
  column.querySelector("[data-chat-canvas]")!.append(overflow);
  const messages = column.querySelector<HTMLElement>(".messages-timeline-scroll")!;
  const lastAnswer = page.getByText("Answer 59 for composer-scroll.");
  await expect.element(lastAnswer).toBeVisible();
  const bottom = messages.scrollTop;
  await userEvent.wheel(lastAnswer, { delta: { y: -300 } });
  await vi.waitFor(() => expect(messages.scrollTop).toBeLessThan(bottom));
  const top = editor.getBoundingClientRect().top;
  await userEvent.wheel(composer, { delta: { y: 600 } });
  // Chromium can also scroll an overflow-hidden ancestor while bringing the caret into view.
  column.scrollBy(0, 600);
  expect(column.scrollTop).toBe(0);
  expect(editor.getBoundingClientRect().top).toBe(top);

  await composer.fill(Array.from({ length: 50 }, (_, i) => `Draft line ${i}`).join("\n"));
  await vi.waitFor(() => expect(editor.scrollHeight).toBeGreaterThan(editor.clientHeight));
  editor.scrollTop = 0;
  await userEvent.wheel(composer, { delta: { y: 160 } });
  await vi.waitFor(() => expect(editor.scrollTop).toBeGreaterThan(0));
  expect(column.scrollTop).toBe(0);
});

it("a shortcut conditioned on rightPanelOpen sees the thread's open right panel", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("thread-panel-shortcut", 1);
  using _environment = installFakeEnvironment([thread], {
    keybindings: mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "ctrl+t", command: "rightPanel.new", when: "rightPanelOpen && !terminalFocus" },
        { key: "ctrl+t", command: "rightPanel.toggle", when: "!rightPanelOpen" },
      ]),
    ),
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const composer = page.getByTestId("composer-editor");
  const toggle = page.getByRole("button", { name: "Toggle right panel", exact: true });
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await page.getByRole("button", { name: /^Files/ }).click();
  await composer.click();
  await userEvent.keyboard("{Control>}t{/Control}");
  await expect.element(page.getByRole("menuitem", { name: /Files/ })).toBeVisible();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
});

it("selecting a side-chat tab focuses that side chat's composer", async () => {
  const parent = threadWithHistory("focus-parent", 1);
  // The shell loaded by the file's first test stays; a family read serves side chats added later.
  const sideChat = (name: string) => ({
    ...threadWithHistory(name, 1),
    sideChatOf: parent.id,
    olderSettled: true as const,
  });
  const side = sideChat("focus-side");
  const otherSide = sideChat("focus-other-side");
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([parent, side, otherSide]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  useRightPanelStore.getState().openSideChat(parentRef, otherSide.id);
  useRightPanelStore.getState().openSideChat(parentRef, side.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  const mainEditor = screen.getByRole("textbox", { name: `Message ${parent.title}`, exact: true });
  const sideEditor = screen.getByRole("textbox", { name: `Message ${side.title}`, exact: true });
  await expect.element(sideEditor).toBeVisible();
  await userEvent.click(mainEditor);
  await userEvent.keyboard("main draft");

  await userEvent.click(screen.getByRole("button", { name: otherSide.title, exact: true }));
  const otherEditor = screen.getByRole("textbox", {
    name: `Message ${otherSide.title}`,
    exact: true,
  });
  await expect.element(otherEditor).toHaveFocus();
  await userEvent.keyboard("other draft");
  await expect.element(otherEditor).toHaveTextContent("other draft");

  await userEvent.click(screen.getByRole("button", { name: side.title, exact: true }));
  await expect.element(sideEditor).toHaveFocus();
  await expect.element(mainEditor).toHaveTextContent("main draft");
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("side-attachments", 1);
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => holdFork && command.type === "thread.fork",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const sendImageToSideChat = async () => {
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(image).toBeVisible();
    await insertText("/side what is this?");
    await userEvent.keyboard("{Enter}");
    await expect.element(image).not.toBeInTheDocument();
  };
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  const sideChatTabs = page.getByRole("button", { name: "Side chat", exact: true });
  const sentMessage = async (fields: Record<string, unknown>, openTabs: number) => {
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", ...fields }),
      ),
    );
    await expect.element(sideChatTabs).toHaveLength(openTabs);
  };

  await sendImageToSideChat();
  await sentMessage(
    {
      text: "what is this?",
      attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      context: {
        version: 1,
        records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
      },
    },
    1,
  );

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await userEvent.click(editor);
  await insertText("/side ");
  await userEvent.keyboard("{Enter}");
  await sentMessage(
    {
      context: expect.objectContaining({
        records: [expect.objectContaining({ kind: "response" })],
      }),
    },
    2,
  );

  // A failed start puts the message back after the draft typed meanwhile.
  holdFork = true;
  await sendImageToSideChat();
  await insertText("next draft");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
      3,
    ),
  );
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(image).toBeVisible();
  await vi.waitFor(() =>
    expect((editor.element() as HTMLElement).innerText.split("\n").filter(Boolean)).toEqual([
      "next draft",
      "/side what is this?",
    ]),
  );
});

it("aligns the timeline scrollbar beside the inline details panel without shifting content", async () => {
  const { innerWidth, innerHeight } = window;
  await page.viewport(1440, 900);
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  using _detailsWidth = {
    [Symbol.dispose]: () => localStorage.removeItem("coop.threadDetailsWidth"),
  };
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const thread = threadWithHistory("inline-details-scrollbar", 30);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const lastAnswer = page.getByText("Answer 29 for inline-details-scrollbar.");
  await expect.element(lastAnswer).toBeVisible();

  const toggleDetails = page.getByRole("button", { name: "Toggle thread details panel" });
  await toggleDetails.click();
  const detailsLocator = page.getByLabelText("Thread details", { exact: true });
  await expect.element(detailsLocator).toBeVisible();

  const canvas = document.querySelector<HTMLElement>("[data-chat-canvas]")!;
  const messages = canvas.querySelector<HTMLElement>(".messages-timeline-scroll")!;
  const detailsPanel = canvas.querySelector<HTMLElement>('[data-thread-details-panel="inline"]')!;
  const composerStack = canvas.querySelector<HTMLElement>('[data-chat-composer-stack="true"]')!;
  const shield = canvas.querySelector<HTMLElement>(".composer-scroll-shield")!;

  const assertAligned = () => {
    const scrollRect = messages.getBoundingClientRect();
    const detailsRect = detailsPanel.getBoundingClientRect();
    const contentLane = messages.querySelector<HTMLElement>(".chat-content-lane")!;
    const contentRect = contentLane.getBoundingClientRect();
    const composerRect = composerStack.getBoundingClientRect();
    const shieldRect = shield.getBoundingClientRect();
    const scrollbarWidth = (messages.offsetWidth - messages.clientWidth) / 2;

    expect(canvas.dataset.timelineScrollbarInset).toBe("true");
    expect(scrollRect.right).toBeLessThanOrEqual(detailsRect.left - 4 + 0.5);
    expect(Math.abs(contentRect.left - composerRect.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(contentRect.width - composerRect.width)).toBeLessThanOrEqual(1);
    expect(shieldRect.right).toBeLessThanOrEqual(scrollRect.right - scrollbarWidth + 0.5);
    expect(shieldRect.right).toBeLessThanOrEqual(detailsRect.left - 4 + 0.5);
  };

  await vi.waitFor(assertAligned);

  const navigations: Array<{ source: string; onScrollbar?: boolean }> = [];
  const viewport = attachTimelineViewport(messages);
  using _viewportListener = { [Symbol.dispose]: () => viewport.dispose() };
  viewport.subscribe((nav) => navigations.push(nav));
  const scrollRect = messages.getBoundingClientRect();
  messages.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      clientX: scrollRect.right - 2,
      clientY: scrollRect.top + 80,
    }),
  );
  expect(navigations.at(-1)).toEqual({ source: "pointer", onScrollbar: true });

  await userEvent.wheel(lastAnswer, { delta: { y: -500 } });
  const scrollToEndButton = page.getByRole("button", { name: "Scroll to end" });
  await expect.element(scrollToEndButton).toBeVisible();
  const scrollToEndRect = scrollToEndButton.element().getBoundingClientRect();
  const composerRect = composerStack.getBoundingClientRect();
  expect(
    Math.abs(
      scrollToEndRect.left +
        scrollToEndRect.width / 2 -
        (composerRect.left + composerRect.width / 2),
    ),
  ).toBeLessThanOrEqual(2);

  const minimap = canvas.querySelector<HTMLElement>('[data-testid="timeline-minimap"]');
  expect(minimap).not.toBeNull();
  expect(
    Math.abs(minimap!.getBoundingClientRect().left - canvas.getBoundingClientRect().left),
  ).toBeLessThanOrEqual(1);

  const resizeHandle = page.getByRole("separator", { name: "Resize thread details sidebar" });
  const handleRect = resizeHandle.element().getBoundingClientRect();
  const initialDetailsWidth = detailsPanel.getBoundingClientRect().width;
  const startX = handleRect.left + handleRect.width / 2;
  const startY = handleRect.top + handleRect.height / 2;
  await cdp().send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: startX,
    y: startY,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await cdp().send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: startX - 80,
    y: startY,
    button: "left",
    buttons: 1,
  });
  await vi.waitFor(() => {
    expect(detailsPanel.getBoundingClientRect().width).toBeGreaterThan(initialDetailsWidth + 60);
    assertAligned();
  });
  await cdp().send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: startX - 80,
    y: startY,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
  await vi.waitFor(assertAligned);

  await page.viewport(1080, 900);
  await vi.waitFor(assertAligned);

  await toggleDetails.click();
  await expect.element(detailsLocator).not.toBeInTheDocument();
  await vi.waitFor(() => {
    expect(canvas.dataset.timelineScrollbarInset).toBeUndefined();
    expect(
      Math.abs(messages.getBoundingClientRect().right - canvas.getBoundingClientRect().right),
    ).toBeLessThanOrEqual(1);
  });
});

it("aligns the draft hero overlay scrollbar beside the inline details panel", async () => {
  const { innerWidth, innerHeight } = window;
  await page.viewport(1440, 900);
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-details-scrollbar");
  const draftThreadId = ThreadId.make("thread-draft-details-scrollbar");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: draftThreadId,
    });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const draftOverlayLocator = page.getByTestId("composer-editor");
  await expect.element(draftOverlayLocator).toBeVisible();
  await act(() =>
    useRightPanelStore
      .getState()
      .setThreadPanelOpen(scopeThreadRef(ENVIRONMENT_ID, draftThreadId), "inline", true),
  );
  const canvas = document.querySelector<HTMLElement>("[data-chat-canvas]")!;
  const draftOverlay = canvas.querySelector<HTMLElement>('[data-draft-hero-overlay="true"]')!;
  const detailsPanel = canvas.querySelector<HTMLElement>('[data-thread-details-panel="inline"]')!;
  const composerStack = draftOverlay.querySelector<HTMLElement>(
    '[data-chat-composer-stack="true"]',
  )!;
  await vi.waitFor(() => {
    expect(canvas.dataset.timelineScrollbarInset).toBe("true");
    const overlayRect = draftOverlay.getBoundingClientRect();
    const detailsRect = detailsPanel.getBoundingClientRect();
    const stackRect = composerStack.getBoundingClientRect();
    expect(overlayRect.right).toBeLessThanOrEqual(detailsRect.left - 4 + 0.5);
    expect(stackRect.right).toBeLessThanOrEqual(detailsRect.left - 32 + 1);
    expect(stackRect.width).toBeGreaterThanOrEqual(700);
  });
});
