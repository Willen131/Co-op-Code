import "~/index.css";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type AutoCompactThresholdSource,
  type OrchestrationV2Subagent,
  type ServerProviderSkill,
} from "@coop-code/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { computeContextUsagePill } from "./ContextUsageMiniPill";
import { deriveComposerTelemetry, formatCompactTokenCount } from "./composerTelemetry.logic";
import type {
  ComposerTelemetryDialogLogicInput,
  ComposerTelemetryDialogViewModel as MockDialogViewModel,
} from "./composerTelemetryDialog.logic";
import {
  describeThreadContextBudget,
  resolveThreadContextBudget,
} from "./threadDetailsContext.logic";

const mockState = vi.hoisted(() => ({
  derive: vi.fn<(input: ComposerTelemetryDialogLogicInput) => MockDialogViewModel>(),
}));

vi.mock("./composerTelemetryDialog.logic", () => ({
  deriveComposerTelemetryDialogModel: (input: ComposerTelemetryDialogLogicInput) =>
    mockState.derive(input),
}));

import { ComposerTelemetryBar } from "./ComposerTelemetryBar";
import { ComposerTelemetryDialog } from "./ComposerTelemetryDialog";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const DT = DateTime.makeUnsafe("2026-06-01T11:55:00.000Z");

function makeBaseTelemetry() {
  return deriveComposerTelemetry({
    telemetry: {
      turnCount: 39,
      stepCount: 1748,
      totalInputTokens: 398_400,
      totalCachedInputTokens: 385_651,
      totalOutputTokens: 12_800,
      totalOutputDurationMs: 53_333,
      timedOutputTokens: 12_800,
      compactionCount: 2,
    },
    contextWindow: { usedTokens: 194_560, maxTokens: 512_000, autoCompactThreshold: 400_000 },
  });
}

function makeEmptyBucket(id: MockDialogViewModel["toolDistribution"][number]["id"]) {
  return {
    id,
    count: 0,
    failedCount: 0,
    percent: 0,
    estimatedTokens: 0,
    suspectedLoopCount: 0,
    calls: [],
    tools: [],
    topObjects: [],
    omittedCount: 0,
    fileCount: 0,
    additions: 0,
    deletions: 0,
  };
}

function makeMockContext(input: {
  readonly usedTokens: number | null;
  readonly modelMaxTokens: number;
  readonly presetMaxContextTokens?: number | null;
  readonly autoCompactThreshold?: number | null;
  readonly autoCompactThresholdSource?: AutoCompactThresholdSource | null;
  readonly isCompactedPending?: boolean;
  readonly beforeTokenCount?: number | null;
}): MockDialogViewModel["context"] {
  const isCompactedPending = input.isCompactedPending === true;
  const budget = resolveThreadContextBudget({
    usedTokens: input.usedTokens,
    modelMaxTokens: input.modelMaxTokens,
    presetMaxContextTokens: input.presetMaxContextTokens ?? null,
    autoCompactThreshold: input.autoCompactThreshold ?? null,
    autoCompactThresholdSource:
      input.autoCompactThreshold != null ? (input.autoCompactThresholdSource ?? null) : null,
  });
  const pill = computeContextUsagePill(input.usedTokens, budget.compactBudgetTokens);
  const description = describeThreadContextBudget(
    budget,
    input.usedTokens,
    formatCompactTokenCount,
  );
  return {
    hasWindow: pill.hasRatio,
    hasUsedOnly:
      !pill.hasRatio &&
      typeof input.usedTokens === "number" &&
      Number.isFinite(input.usedTokens) &&
      input.usedTokens > 0,
    isCompactedPending,
    beforeTokenCount: isCompactedPending ? (input.beforeTokenCount ?? null) : null,
    usedTokens: input.usedTokens,
    maxTokens: budget.effectiveMaxTokens,
    modelMaxTokens: budget.modelMaxTokens,
    presetCap: budget.presetCap,
    usesPresetCap: budget.usesPresetCap,
    compactBudgetTokens: budget.compactBudgetTokens,
    ratio: pill.ratio,
    percent: pill.percent,
    precisePercentLabel: `${(pill.ratio * 100).toFixed(1)}%`,
    tone: pill.tone,
    fillColor: pill.fillColor,
    availableTokens: budget.space.available,
    availablePercent: budget.availablePercent,
    hasReachedCompactBudget: budget.hasReachedCompactBudget,
    hasReachedAutoCompact: budget.hasReachedAutoCompact,
    effectiveCompactAt: budget.effectiveCompactAt,
    autoCompactThresholdSource: budget.autoCompactThresholdSource,
    autoCompactSourceLabel: description.sourceLabel,
    description,
  };
}

function makeBaseViewModel(overrides: Partial<MockDialogViewModel> = {}): MockDialogViewModel {
  return {
    header: {
      status: "idle",
      activeActionKind: null,
      activeActionDetail: null,
      activeStepElapsedMs: null,
      scopeKind: "full_thread",
      loadedTurnCount: 39,
      totalTurnCount: 39,
    },
    metricStrip: {
      turnCount: 39,
      stepCount: 1748,
      contextPercent: 38,
      isCompactedPending: false,
      cacheHitRateLabel: "96.8%",
      tokensPerSecondLabel: "240",
      totalDurationMs: 3_720_000,
    },
    cacheHitRateLabel: "96.8%",
    context: makeMockContext({
      usedTokens: 194_560,
      modelMaxTokens: 512_000,
      autoCompactThreshold: 400_000,
      autoCompactThresholdSource: "observed",
    }),
    tokenBreakdown: {
      totalTokens: 411_200,
      rows: [
        {
          id: "cached_input",
          tokens: 385_651,
          percent: 93.8,
          percentLabel: "93.8%",
          color: "var(--info)",
        },
        {
          id: "uncached_input",
          tokens: 12_749,
          percent: 3.1,
          percentLabel: "3.1%",
          color: "var(--warning)",
        },
        {
          id: "output",
          tokens: 12_800,
          percent: 3.1,
          percentLabel: "3.1%",
          color: "var(--text-secondary)",
        },
      ],
      showSubagentSplit: false,
      ownershipRows: [],
    },
    usageLimits: { cards: [], unavailableMessage: null },
    topSlowSteps: [],
    topTokenSteps: [],
    changedFiles: { totalFiles: 0, totalAdditions: 0, totalDeletions: 0, files: [] },
    compaction: { totalCount: 0, loadedCount: 0, unloadedEarlierCount: 0, latest: null },
    toolDistribution: [
      makeEmptyBucket("file_read_search"),
      makeEmptyBucket("terminal_commands"),
      makeEmptyBucket("code_edits_writes"),
      makeEmptyBucket("subagents_mcp"),
    ],
    skillsAndCompaction: { enabledSkillNames: [], triggeredSkillNames: [], latestCompaction: null },
    compactionHistory: [],
    skillRows: [],
    subagentRows: [],
    subagentsSummary: {
      totalCount: 0,
      loadedCount: 0,
      runningCount: 0,
      failedCount: 0,
      completedCount: 0,
    },
    turnTrends: [],
    timing: { outputMs: null, toolMs: null, otherMs: null },
    anomalies: {
      totalCount: 0,
      dominantKind: null,
      dominantCount: 0,
      latestTurnOrdinal: null,
      counts: { error: 0, retry: 0, tool_failure: 0, interrupted: 0, failed: 0 },
      items: [],
    },
    cost: { reported: null, estimatedCostUsd: null, cacheSavingsUsd: null },
    ...overrides,
  };
}

function setup(overrides: Partial<MockDialogViewModel> = {}) {
  const viewModel = makeBaseViewModel(overrides);
  mockState.derive.mockReset().mockReturnValue(viewModel);
  return { viewModel, model: makeBaseTelemetry() };
}

function makeSkill(index: number): ServerProviderSkill {
  return {
    name: `skill-${index}`,
    displayName: `Skill ${index}`,
    description: `Description for skill ${index}`,
    shortDescription: `Summary ${index}`,
    path: `/workspace/.skills/skill-${index}/SKILL.md`,
    scope: index % 2 === 0 ? "workspace" : "user",
    enabled: true,
  };
}

function makeSubagent(
  index: number,
  overrides: Partial<OrchestrationV2Subagent> = {},
): OrchestrationV2Subagent {
  return {
    id: NodeId.make(`sub-${index}`),
    threadId: ThreadId.make("parent-thread"),
    runId: null,
    parentNodeId: NodeId.make("root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex-1"),
    providerThreadId: null,
    childThreadId: ThreadId.make(`child-${index}`),
    nativeTaskRef: null,
    prompt: `Investigate module ${index}`,
    title: `Wave 2B - Audit module ${index}`,
    model: "gpt-5.4",
    status: "completed",
    result: null,
    startedAt: DT,
    completedAt: DT,
    updatedAt: DT,
    ...overrides,
  };
}

describe("ComposerTelemetryDialog", () => {
  it("supports 4-tab click and arrow-key navigation, remembers active tab, and handles anomaly banner jumps", async () => {
    const onOpenChange = vi.fn();
    const onJumpToTarget = vi.fn();
    const { model } = setup({
      header: {
        status: "running",
        activeActionKind: "tool",
        activeActionDetail: "Running tests",
        activeStepElapsedMs: 12_000,
        scopeKind: "loaded_window",
        loadedTurnCount: 15,
        totalTurnCount: 39,
      },
      anomalies: {
        totalCount: 2,
        dominantKind: "tool_failure",
        dominantCount: 2,
        latestTurnOrdinal: 31,
        counts: { error: 0, retry: 0, tool_failure: 2, interrupted: 0, failed: 0 },
        items: [
          {
            id: "a-1",
            kind: "tool_failure",
            title: "vp test",
            message: "exit 1",
            turnOrdinal: 31,
            stepOrdinal: 42,
            atMs: NOW - 15_000,
            jumpTarget: {
              turnItemId: "item-42",
              providerTurnId: "pt-31",
              runId: "run-31",
              turnOrdinal: 31,
              unloaded: false,
            },
          },
          {
            id: "a-2",
            kind: "tool_failure",
            title: "old lint",
            message: "earlier failure",
            turnOrdinal: 4,
            stepOrdinal: 5,
            atMs: NOW - 900_000,
            jumpTarget: {
              turnItemId: "item-5",
              providerTurnId: "pt-4",
              runId: "run-4",
              turnOrdinal: 4,
              unloaded: true,
            },
          },
        ],
      },
    });

    await using screen = await render(
      <ComposerTelemetryDialog
        open
        onOpenChange={onOpenChange}
        model={model}
        now={NOW}
        onJumpToTarget={onJumpToTarget}
      />,
    );

    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Running")).toBeVisible();
    await expect.element(dialog.getByText("Running tests · 12s")).toBeVisible();
    await expect.element(dialog.getByText("38%")).toBeVisible();
    await expect.element(dialog.getByText("96.8%")).toBeVisible();

    const overviewTab = dialog.getByRole("tab", { name: "Overview" });
    const tokensTab = dialog.getByRole("tab", { name: "Tokens" });
    const toolsTab = dialog.getByRole("tab", { name: "Tools" });
    await expect.element(overviewTab).toHaveAttribute("aria-selected", "true");

    await userEvent.click(overviewTab);
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(tokensTab).toHaveAttribute("aria-selected", "true");
    await expect
      .element(dialog.getByText("Provider did not report cost or quota data"))
      .toBeVisible();
    await expect.element(dialog.getByText("398,400")).toBeVisible();

    await userEvent.keyboard("{ArrowRight}");
    await expect.element(toolsTab).toHaveAttribute("aria-selected", "true");

    // Unmounting and remounting preserves the last active tab ("tools").
    await screen.rerender(<div />);
    await screen.rerender(
      <ComposerTelemetryDialog
        open
        onOpenChange={onOpenChange}
        model={model}
        now={NOW}
        onJumpToTarget={onJumpToTarget}
      />,
    );
    await expect
      .element(dialog.getByRole("tab", { name: "Tools" }))
      .toHaveAttribute("aria-selected", "true");

    await userEvent.click(dialog.getByRole("button", { name: /2 anomalies/i }));
    const jumpButtons = dialog.getByRole("button", { name: "Jump" });
    await expect.element(jumpButtons.nth(1)).toBeDisabled();
    await userEvent.click(jumpButtons.nth(0));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onJumpToTarget).toHaveBeenCalledWith(
      expect.objectContaining({ turnItemId: "item-42", unloaded: false }),
    );

    // Reset remembered tab to Overview for subsequent tests.
    await userEvent.click(dialog.getByRole("tab", { name: "Overview" }));
  });

  it("renders overview trends with compaction/warning markers and switches top 5 steps", async () => {
    const onOpenChange = vi.fn();
    const onJumpToTarget = vi.fn();
    const { model } = setup({
      timing: { outputMs: 12_000, toolMs: 18_000, otherMs: 6_000 },
      turnTrends: [
        {
          turnId: "pt-1",
          turnOrdinal: 1,
          totalTurnTokens: 48_000,
          usedTokens: 48_000,
          maxTokens: 512_000,
          inputTokens: 45_000,
          outputTokens: 3_000,
          cacheHitPercent: 92,
          cacheDropPoints: null,
          durationMs: 4_000,
          compacted: false,
          warning: false,
          jumpTarget: {
            turnItemId: null,
            providerTurnId: "pt-1",
            runId: "run-1",
            turnOrdinal: 1,
            unloaded: false,
          },
        },
        {
          turnId: "pt-2",
          turnOrdinal: 2,
          totalTurnTokens: 96_000,
          usedTokens: 96_000,
          maxTokens: 512_000,
          inputTokens: 90_000,
          outputTokens: 6_000,
          cacheHitPercent: 45,
          cacheDropPoints: 47,
          durationMs: 8_000,
          compacted: true,
          warning: true,
          jumpTarget: {
            turnItemId: null,
            providerTurnId: "pt-2",
            runId: "run-2",
            turnOrdinal: 2,
            unloaded: false,
          },
        },
      ],
      topSlowSteps: [
        {
          itemId: "slow-1",
          stepOrdinal: 19,
          turnOrdinal: 2,
          toolName: "bash",
          detailLabel: "vp test run",
          durationMs: 14_200,
          estimatedTokens: 3_200,
          failed: false,
          jumpTarget: {
            turnItemId: "slow-1",
            providerTurnId: "pt-2",
            runId: "run-2",
            turnOrdinal: 2,
            unloaded: false,
          },
        },
      ],
      topTokenSteps: [
        {
          itemId: "tok-1",
          stepOrdinal: 8,
          turnOrdinal: 1,
          toolName: "read_file",
          detailLabel: "ChatView.tsx",
          durationMs: 900,
          estimatedTokens: 28_400,
          failed: false,
          jumpTarget: {
            turnItemId: "tok-1",
            providerTurnId: "pt-1",
            runId: "run-1",
            turnOrdinal: 1,
            unloaded: false,
          },
        },
      ],
    });

    await using _screen = await render(
      <ComposerTelemetryDialog
        open
        onOpenChange={onOpenChange}
        model={model}
        now={NOW}
        onJumpToTarget={onJumpToTarget}
      />,
    );

    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Token composition")).toBeVisible();
    await expect.element(dialog.getByText("Time breakdown")).toBeVisible();
    await expect
      .element(dialog.getByRole("img", { name: "Turn token usage and cache hit rate" }))
      .toBeVisible();
    await expect.element(dialog.getByText("Compact").first()).toBeVisible();
    await expect.element(dialog.getByText("vp test run")).toBeVisible();

    await userEvent.click(dialog.getByRole("button", { name: "Most tokens" }));
    await expect.element(dialog.getByText("ChatView.tsx")).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: /ChatView\.tsx/i }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onJumpToTarget).toHaveBeenCalledWith(expect.objectContaining({ turnItemId: "tok-1" }));
  });

  it("renders tool loops, changed file click callback, skills expand, and unloaded compaction state", async () => {
    const onOpenChange = vi.fn();
    const onOpenChangedFile = vi.fn();
    const onJumpToTarget = vi.fn();
    const { model } = setup({
      toolDistribution: [
        makeEmptyBucket("file_read_search"),
        {
          ...makeEmptyBucket("terminal_commands"),
          count: 4,
          failedCount: 2,
          percent: 100,
          estimatedTokens: 6_400,
          suspectedLoopCount: 2,
          omittedCount: 1,
          calls: [
            {
              itemId: "cmd-1",
              stepOrdinal: 12,
              turnOrdinal: 3,
              toolName: "bash",
              label: "pnpm test",
              durationMs: 3_100,
              estimatedTokens: 4_200,
              failed: true,
              exitCode: 1,
              omitted: true,
              loopStreak: 3,
              jumpTarget: {
                turnItemId: "cmd-1",
                providerTurnId: "pt-3",
                runId: "run-3",
                turnOrdinal: 3,
                unloaded: false,
              },
            },
          ],
        },
        makeEmptyBucket("code_edits_writes"),
        makeEmptyBucket("subagents_mcp"),
      ],
      changedFiles: {
        totalFiles: 1,
        totalAdditions: 42,
        totalDeletions: 12,
        files: [
          {
            path: "apps/web/src/components/ChatView.tsx",
            editCount: 2,
            additions: 42,
            deletions: 12,
            latestRunId: "run-3",
            latestTurnItemId: "edit-1",
          },
        ],
      },
      skillRows: Array.from({ length: 8 }, (_, idx) => ({
        skill: makeSkill(idx + 1),
        count: idx === 0 ? 3 : 0,
      })),
      compaction: {
        totalCount: 3,
        loadedCount: 0,
        unloadedEarlierCount: 3,
        latest: {
          beforeTokenCount: 160_000,
          afterTokenCount: 48_000,
          savedTokens: 112_000,
          savedPercentLabel: "70%",
          trigger: "auto",
          completedAtMs: NOW - 300_000,
          turnOrdinal: 10,
        },
      },
    });

    await using _screen = await render(
      <ComposerTelemetryDialog
        open
        onOpenChange={onOpenChange}
        model={model}
        now={NOW}
        onOpenChangedFile={onOpenChangedFile}
        onJumpToTarget={onJumpToTarget}
      />,
    );

    const dialog = page.getByRole("dialog");
    await userEvent.click(dialog.getByRole("tab", { name: "Tools" }));
    await expect.element(dialog.getByText("Loop ×2")).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: /Terminal commands/i }));
    await expect.element(dialog.getByText("Suspected loop")).toBeVisible();
    await expect.element(dialog.getByText(/omitted output/i)).toBeVisible();

    await userEvent.click(dialog.getByRole("button", { name: /1 changed file/i }));
    await userEvent.click(dialog.getByRole("button", { name: /ChatView\.tsx/i }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onOpenChangedFile).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "apps/web/src/components/ChatView.tsx",
        latestRunId: "run-3",
      }),
    );

    await expect.element(dialog.getByText("Skill 7")).not.toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "+2" }));
    await expect.element(dialog.getByText("Skill 7")).toBeVisible();
    await expect
      .element(dialog.getByText(/3 earlier compactions are outside loaded history/i))
      .toBeVisible();
    await expect.element(dialog.getByText("Latest compaction")).toBeVisible();
    await expect.element(dialog.getByText("-70%")).toBeVisible();
    await userEvent.click(dialog.getByRole("tab", { name: "Overview" }));
  });

  it("renders full subagent table without truncating to 5 rows and wires ComposerTelemetryBar props", async () => {
    const onSelectThread = vi.fn();
    const onOpenChangedFile = vi.fn();
    const onJumpToTarget = vi.fn();
    const remoteEnv = EnvironmentId.make("env-remote");
    const remoteThread = ThreadId.make("remote-child-7");

    const rows = Array.from({ length: 7 }, (_, i) => {
      const idx = i + 1;
      const isRemote = idx === 7;
      const subagent = makeSubagent(idx, {
        status: idx === 1 ? "running" : idx === 2 ? "failed" : "completed",
        ...(isRemote
          ? {
              childThreadId: null,
              remoteChild: {
                environmentId: remoteEnv,
                threadId: remoteThread,
                label: "Remote VPS",
                title: "Wave 2B - Audit module 7",
              },
            }
          : {}),
      });
      return {
        subagent,
        displayTitle: `Audit module ${idx}`,
        fullTitle: `Wave 2B - Audit module ${idx}`,
        modelLabel: "gpt-5.4",
        durationMs: idx * 5_000,
        totalTokens: idx === 1 ? 18_400 : null,
        statusGroup:
          idx === 1
            ? ("active" as const)
            : idx === 2
              ? ("failed" as const)
              : ("completed" as const),
      };
    });

    setup({
      subagentRows: rows,
      subagentsSummary: {
        totalCount: 7,
        loadedCount: 7,
        runningCount: 1,
        failedCount: 1,
        completedCount: 5,
      },
    });

    const runs = [{ id: RunId.make("run-1"), status: "completed" }] as const;
    const loadedMap = new Map<string, number>([["child-1", 18_400]]);

    await using _screen = await render(
      <ComposerTelemetryBar
        runs={runs}
        isForkThread
        awaitingApproval
        loadedSubagentTokensByThreadId={loadedMap}
        telemetry={{
          turnCount: 39,
          stepCount: 1748,
          totalInputTokens: 398_400,
          totalCachedInputTokens: 385_651,
          totalOutputTokens: 12_800,
          totalOutputDurationMs: 53_333,
          timedOutputTokens: 12_800,
          compactionCount: 0,
        }}
        subagents={rows.map((row) => row.subagent)}
        onSelectThread={onSelectThread}
        onOpenChangedFile={onOpenChangedFile}
        onJumpToTarget={onJumpToTarget}
      />,
    );

    expect(mockState.derive).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: /39 turns/i }));
    expect(mockState.derive).toHaveBeenCalledWith(
      expect.objectContaining({
        runs,
        isForkThread: true,
        awaitingApproval: true,
        loadedSubagentTokensByThreadId: loadedMap,
      }),
    );

    const dialog = page.getByRole("dialog");
    await userEvent.click(dialog.getByRole("tab", { name: "Subagents" }));
    await expect.element(dialog.getByText(/7 subagents/i)).toBeVisible();
    await expect.element(dialog.getByText("Audit module 1")).toBeVisible();
    await expect.element(dialog.getByText("18.4K")).toBeVisible();
    await expect.element(dialog.getByText("Audit module 7")).toBeVisible();

    await userEvent.click(dialog.getByRole("button", { name: "Audit module 7" }));
    await expect.element(dialog).not.toBeInTheDocument();
    expect(onSelectThread).toHaveBeenCalledWith(remoteThread, remoteEnv);

    // Restore remembered tab to Overview so test ordering stays independent.
    await userEvent.click(page.getByRole("button", { name: /39 turns/i }));
    await userEvent.click(page.getByRole("dialog").getByRole("tab", { name: "Overview" }));
  });

  it("displays reported currency cost, cache savings, ownership split, and compacted-pending context on Tokens tab", async () => {
    const { model } = setup({
      context: makeMockContext({
        usedTokens: null,
        modelMaxTokens: 512_000,
        autoCompactThreshold: 400_000,
        autoCompactThresholdSource: "observed",
        isCompactedPending: true,
        beforeTokenCount: 185_000,
      }),
      tokenBreakdown: {
        ...makeBaseViewModel().tokenBreakdown,
        showSubagentSplit: true,
        ownershipRows: [
          {
            id: "main_thread",
            tokens: 300_000,
            percent: 73.0,
            percentLabel: "73.0%",
            color: "var(--emerald-accent)",
          },
          {
            id: "subagents",
            tokens: 111_200,
            percent: 27.0,
            percentLabel: "27.0%",
            color: "var(--warning)",
          },
        ],
      },
      cost: {
        reported: { amount: 1.45, currency: "EUR" },
        estimatedCostUsd: 2.1,
        cacheSavingsUsd: 0.85,
      },
    });

    await using screen = await render(
      <ComposerTelemetryDialog open onOpenChange={vi.fn()} model={model} now={NOW} />,
    );

    const dialog = page.getByRole("dialog");
    await userEvent.click(dialog.getByRole("tab", { name: "Tokens" }));
    await expect.element(dialog.getByText("Compacted / 400K")).toBeVisible();
    await expect
      .element(dialog.getByText("Context usage updates after the next reply."))
      .toBeVisible();
    await expect
      .element(dialog.getByText("Counted against observed auto-compact 400K · Model window 512K"))
      .toBeVisible();
    await expect.element(dialog.getByText("Main thread vs subagents")).toBeVisible();
    await expect.element(dialog.getByText(/€1\.45|1\.45/)).toBeVisible();
    await expect.element(dialog.getByText(/Saved \$0\.85 from cache/i)).toBeVisible();

    const { model: freeModel } = setup({
      context: makeMockContext({
        usedTokens: 194_560,
        modelMaxTokens: 512_000,
      }),
      cost: {
        reported: { amount: 0, currency: "USD" },
        estimatedCostUsd: 2.1,
        cacheSavingsUsd: null,
      },
    });
    await screen.rerender(
      <ComposerTelemetryDialog open onOpenChange={vi.fn()} model={freeModel} now={NOW} />,
    );
    await expect.element(dialog.getByText("$0.00")).toBeVisible();
    await expect.element(dialog.getByText("Reported")).toBeVisible();
    await expect.element(dialog.getByText("$2.10")).not.toBeInTheDocument();
    await expect.element(dialog.getByText("194.6K / 512K")).toBeVisible();
    await expect.element(dialog.getByText("Model window 512K")).toBeVisible();
    await expect.element(dialog.getByText("38% used")).toBeVisible();
    await expect.element(dialog.getByText("Free space: 317.4K (62%)")).toBeVisible();

    const { model: calibratedModel } = setup({
      context: makeMockContext({
        usedTokens: 194_560,
        modelMaxTokens: 512_000,
        autoCompactThreshold: 400_000,
        autoCompactThresholdSource: "observed",
      }),
    });
    await screen.rerender(
      <ComposerTelemetryDialog open onOpenChange={vi.fn()} model={calibratedModel} now={NOW} />,
    );
    await expect.element(dialog.getByText("194.6K / 400K")).toBeVisible();
    await expect.element(dialog.getByText("49% used")).toBeVisible();
    await expect
      .element(dialog.getByText("Available before auto-compact: 205.4K (51%)"))
      .toBeVisible();
    await expect
      .element(dialog.getByText("Counted against observed auto-compact 400K · Model window 512K"))
      .toBeVisible();

    const { model: overshootModel } = setup({
      context: makeMockContext({
        usedTokens: 430_000,
        modelMaxTokens: 512_000,
        autoCompactThreshold: 400_000,
        autoCompactThresholdSource: "observed",
      }),
    });
    await screen.rerender(
      <ComposerTelemetryDialog open onOpenChange={vi.fn()} model={overshootModel} now={NOW} />,
    );
    await expect.element(dialog.getByText("430K / 400K")).toBeVisible();
    await expect.element(dialog.getByText("100% used")).toBeVisible();
    await expect.element(dialog.getByText("Available before auto-compact: 0 (0%)")).toBeVisible();
    await expect
      .element(dialog.getByText("Reached estimated auto-compact threshold"))
      .toBeVisible();

    await userEvent.click(dialog.getByRole("tab", { name: "Overview" }));
  });
});
