import "~/index.css";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  ThreadId,
  type OrchestrationV2Subagent,
  type ServerProviderSkill,
} from "@coop-code/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { deriveComposerTelemetry } from "./composerTelemetry.logic";
import type {
  ComposerTelemetryDialogLogicInput,
  ComposerTelemetryDialogViewModel as MockDialogViewModel,
} from "./composerTelemetryDialog.logic";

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
      turnCount: 4,
      stepCount: 14,
      totalInputTokens: 120_000,
      totalCachedInputTokens: 84_000,
      totalOutputTokens: 8_000,
      totalOutputDurationMs: 20_000,
      timedOutputTokens: 8_000,
      compactionCount: 2,
    },
    contextWindow: { usedTokens: 90_000, maxTokens: 200_000, autoCompactThreshold: 170_000 },
  });
}

function makeBaseViewModel(overrides: Partial<MockDialogViewModel> = {}): MockDialogViewModel {
  return {
    cacheHitRateLabel: "70.0%",
    context: {
      hasWindow: true,
      hasUsedOnly: false,
      isCompactedPending: false,
      beforeTokenCount: null,
      usedTokens: 90_000,
      maxTokens: 200_000,
      compactBudgetTokens: 170_000,
      ratio: 0.45,
      percent: 45,
      precisePercentLabel: "45.0%",
      compactRatio: 90_000 / 170_000,
      compactPercent: 53,
      compactPrecisePercentLabel: "52.9%",
      tone: "normal",
      fillColor: "#10b981",
      bufferTokens: 30_000,
      freeTokens: 80_000,
      effectiveCompactAt: 170_000,
      autoCompactThresholdSource: "observed",
      autoCompactSourceLabel: "Observed",
      untilAutoCompactTokens: 80_000,
    },
    tokenBreakdown: {
      totalTokens: 128_000,
      rows: [
        {
          id: "cached_input",
          tokens: 84_000,
          percent: 65.6,
          percentLabel: "65.6%",
          color: "var(--info)",
        },
        {
          id: "uncached_input",
          tokens: 36_000,
          percent: 28.1,
          percentLabel: "28.1%",
          color: "var(--warning)",
        },
        {
          id: "output",
          tokens: 8_000,
          percent: 6.3,
          percentLabel: "6.3%",
          color: "var(--text-secondary)",
        },
      ],
      showSubagentSplit: false,
      ownershipRows: [],
    },
    usageLimits: { cards: [], unavailableMessage: null },
    toolDistribution: [
      {
        id: "file_read_search",
        count: 0,
        failedCount: 0,
        percent: 0,
        estimatedTokens: 0,
        tools: [],
        topObjects: [],
        omittedCount: 0,
        additions: 0,
        deletions: 0,
        fileCount: 0,
      },
      {
        id: "terminal_commands",
        count: 0,
        failedCount: 0,
        percent: 0,
        estimatedTokens: 0,
        tools: [],
        topObjects: [],
        omittedCount: 0,
        additions: 0,
        deletions: 0,
        fileCount: 0,
      },
      {
        id: "code_edits_writes",
        count: 0,
        failedCount: 0,
        percent: 0,
        estimatedTokens: 0,
        tools: [],
        topObjects: [],
        omittedCount: 0,
        additions: 0,
        deletions: 0,
        fileCount: 0,
      },
      {
        id: "subagents_mcp",
        count: 0,
        failedCount: 0,
        percent: 0,
        estimatedTokens: 0,
        tools: [],
        topObjects: [],
        omittedCount: 0,
        additions: 0,
        deletions: 0,
        fileCount: 0,
      },
    ],
    skillsAndCompaction: { enabledSkillNames: [], triggeredSkillNames: [], latestCompaction: null },
    compactionHistory: [],
    skillRows: [],
    subagentRows: [],
    turnTrends: [],
    timing: { outputMs: null, toolMs: null, otherMs: null },
    anomalies: {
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

function makeSkill(
  index: number,
  overrides: Partial<ServerProviderSkill> = {},
): ServerProviderSkill {
  return {
    name: `skill-${index}`,
    displayName: `Skill ${index}`,
    description: `Detailed description for skill ${index}`,
    shortDescription: `Short summary ${index}`,
    path: `/workspace/.skills/skill-${index}/SKILL.md`,
    scope: index % 2 === 0 ? "workspace" : "user",
    enabled: true,
    ...overrides,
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
    prompt: `Investigate module ${index} thoroughly and report back`,
    title: `Subagent task ${index}`,
    model: null,
    status: "completed",
    result: null,
    startedAt: DT,
    completedAt: DT,
    updatedAt: DT,
    ...overrides,
  };
}

describe("ComposerTelemetryDialog", () => {
  it("shows latest compaction from history, expands all history with 2-line summary toggle, and distinguishes pending vs unreported", async () => {
    const longSummary =
      "Condensed earlier repository exploration, schema analysis, test fixture design, and rollout checklist into a compact state snapshot for continuation.";
    const { model } = setup({
      compactionHistory: [
        {
          beforeTokenCount: 180_000,
          afterTokenCount: null,
          savedTokens: null,
          savedPercentLabel: null,
          id: "first",
          completedAtMs: NOW - 15 * 60_000,
          turnOrdinal: 2,
          trigger: "manual",
          summary: longSummary,
        },
        {
          beforeTokenCount: 160_000,
          afterTokenCount: 40_000,
          savedTokens: 120_000,
          savedPercentLabel: "75%",
          id: "second",
          completedAtMs: NOW - 5 * 60_000,
          turnOrdinal: 5,
          trigger: "auto",
          summary: "Trimmed verbose build logs and kept active diff context.",
        },
      ],
    });

    await using screen = await render(
      <ComposerTelemetryDialog open onOpenChange={() => {}} model={model} now={NOW} />,
    );
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText(/160K → 40K/)).toBeVisible();
    await expect.element(dialog.getByText("(-75%)")).toBeVisible();
    await expect.element(dialog.getByText(/Turn 5/)).toBeVisible();
    await expect
      .element(dialog.getByText("80K tokens until auto-compaction (170K · Observed)"))
      .toBeVisible();
    await expect.element(dialog.getByText(longSummary)).not.toBeInTheDocument();

    const badgeButton = dialog.getByRole("button", { name: /Compacted 2x/i });
    await badgeButton.click();
    await expect.element(badgeButton).toHaveAttribute("aria-expanded", "true");
    await expect.element(dialog.getByText(/Turn 2/)).toBeVisible();
    await expect.element(dialog.getByText(/Post-compaction usage not reported/)).toBeVisible();
    const summaryEl = dialog.getByText(longSummary);
    await expect.element(summaryEl).toHaveClass("line-clamp-2");
    await dialog.getByRole("button", { name: "Show more" }).first().click();
    await expect.element(summaryEl).not.toHaveClass("line-clamp-2");
    await dialog.getByRole("button", { name: "Show less" }).first().click();
    await expect.element(summaryEl).toHaveClass("line-clamp-2");
    await dialog.getByRole("button", { name: /Last compaction/i }).click();
    await expect.element(dialog.getByText(longSummary)).not.toBeInTheDocument();

    // Non-pending afterTokenCount=null vs pending afterTokenCount=null
    const base = makeBaseViewModel();
    mockState.derive.mockReturnValue({
      ...base,
      context: { ...base.context, isCompactedPending: true, hasWindow: false, usedTokens: null },
      compactionHistory: [
        {
          beforeTokenCount: 190_000,
          afterTokenCount: null,
          savedTokens: null,
          savedPercentLabel: null,
          id: "third",
          completedAtMs: NOW - 60_000,
          turnOrdinal: 6,
          trigger: "auto",
          summary: null,
        },
      ],
    });
    await screen.rerender(
      <ComposerTelemetryDialog open onOpenChange={() => {}} model={model} now={NOW} />,
    );
    await expect
      .element(dialog.getByText("Before compaction 190K · Waiting for next reply"))
      .toBeVisible();
  });

  it("drills into tool buckets via keyboard and click, translates subagent tool, and shows file count when edits lack line diff", async () => {
    const { model } = setup({
      toolDistribution: [
        {
          id: "file_read_search",
          count: 8,
          failedCount: 1,
          percent: 40,
          estimatedTokens: 2_400,
          omittedCount: 3,
          additions: 0,
          deletions: 0,
          fileCount: 0,
          tools: [
            { name: "read_file", count: 8, failedCount: 1, percent: 100, estimatedTokens: 2_400 },
          ],
          topObjects: [
            {
              label: "src/ChatView.tsx",
              count: 5,
              failedCount: 0,
              percent: 62.5,
              estimatedTokens: 1_500,
              durationMs: null,
              exitCode: null,
              fileCount: 1,
              additions: 0,
              deletions: 0,
              status: null,
            },
          ],
        },
        {
          id: "terminal_commands",
          count: 3,
          failedCount: 1,
          percent: 15,
          estimatedTokens: 900,
          omittedCount: 0,
          additions: 0,
          deletions: 0,
          fileCount: 0,
          tools: [{ name: "bash", count: 3, failedCount: 1, percent: 100, estimatedTokens: 900 }],
          topObjects: [
            {
              label: "vp test run",
              count: 1,
              failedCount: 1,
              percent: 33.3,
              estimatedTokens: 400,
              durationMs: 3_200,
              exitCode: 1,
              fileCount: 0,
              additions: 0,
              deletions: 0,
              status: "failed",
            },
          ],
        },
        {
          id: "code_edits_writes",
          count: 4,
          failedCount: 0,
          percent: 20,
          estimatedTokens: 600,
          omittedCount: 0,
          additions: 0,
          deletions: 0,
          fileCount: 3,
          tools: [
            { name: "edit_file", count: 4, failedCount: 0, percent: 100, estimatedTokens: 600 },
          ],
          topObjects: [
            {
              label: "src/Dialog.tsx",
              count: 2,
              failedCount: 0,
              percent: 50,
              estimatedTokens: 300,
              durationMs: null,
              exitCode: null,
              fileCount: 1,
              additions: 12,
              deletions: 4,
              status: null,
            },
          ],
        },
        {
          id: "subagents_mcp",
          count: 5,
          failedCount: 0,
          percent: 25,
          estimatedTokens: 1_200,
          omittedCount: 0,
          additions: 0,
          deletions: 0,
          fileCount: 0,
          tools: [
            { name: "subagent", count: 2, failedCount: 0, percent: 40, estimatedTokens: 500 },
          ],
          topObjects: [
            {
              label: "github-mcp",
              count: 3,
              failedCount: 0,
              percent: 60,
              estimatedTokens: 700,
              durationMs: 1_400,
              exitCode: null,
              fileCount: 0,
              additions: 0,
              deletions: 0,
              status: "completed",
            },
          ],
        },
      ],
    });

    await using _screen = await render(
      <ComposerTelemetryDialog open onOpenChange={() => {}} model={model} now={NOW} />,
    );
    const dialog = page.getByRole("dialog");

    const editsBtn = dialog.getByRole("button", { name: /Code edits & writes/i });
    await expect.element(editsBtn).toHaveAttribute("aria-expanded", "false");
    await expect.element(editsBtn.getByText("3 files")).toBeVisible();

    const readBtn = dialog.getByRole("button", { name: /File reads & search/i });
    await readBtn.click();
    await expect.element(readBtn).toHaveAttribute("aria-expanded", "true");
    await expect
      .element(dialog.getByText("Estimates use loaded text only. 3 large outputs omitted."))
      .toBeVisible();
    await expect.element(dialog.getByText("read_file")).toBeVisible();
    await expect.element(dialog.getByText("src/ChatView.tsx")).toBeVisible();

    const termBtn = dialog.getByRole("button", { name: /Terminal & commands/i });
    (termBtn.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(termBtn).toHaveAttribute("aria-expanded", "true");
    await expect.element(dialog.getByText("vp test run")).toBeVisible();
    await expect.element(dialog.getByText("exit 1")).toBeVisible();

    const subMcpBtn = dialog.getByRole("button", { name: /Subagents & MCP/i });
    await subMcpBtn.click();
    await expect.element(dialog.getByText("Subagent", { exact: true })).toBeVisible();
    await expect.element(dialog.getByText("github-mcp")).toBeVisible();
  });

  it("highlights triggered skills while keeping untriggered ones, expands past 6 bidirectionally, and shows skill details", async () => {
    const skills = Array.from({ length: 8 }, (_, idx) => ({
      skill: makeSkill(idx + 1),
      count: idx < 2 ? 3 - idx : 0,
    }));
    const { model } = setup({ skillRows: skills });

    await using _screen = await render(
      <ComposerTelemetryDialog open onOpenChange={() => {}} model={model} now={NOW} />,
    );
    const dialog = page.getByRole("dialog");

    await expect.element(dialog.getByRole("button", { name: /Skill 1/ })).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: /Skill 3/ })).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: /Skill 7/ })).not.toBeInTheDocument();

    const moreBtn = dialog.getByRole("button", { name: /Show 2 more/i });
    await moreBtn.click();
    await expect.element(dialog.getByRole("button", { name: /Skill 8/ })).toBeVisible();

    await dialog.getByRole("button", { name: /Skill 1/ }).click();
    await expect.element(dialog.getByText("skill-1")).toBeVisible();
    await expect.element(dialog.getByText("Short summary 1")).toBeVisible();
    await expect.element(dialog.getByText("/workspace/.skills/skill-1/SKILL.md")).toBeVisible();
    await expect.element(dialog.getByText("user")).toBeVisible();
    await expect.element(dialog.getByText(/3 triggers/)).toBeVisible();

    await dialog.getByRole("button", { name: /Show less/i }).click();
    await expect.element(dialog.getByRole("button", { name: /Skill 8/ })).not.toBeInTheDocument();
  });

  it("forwards providerTurns and onSelectThread from bar, expands subagents past 5, and closes before navigating local or remote child", async () => {
    const remoteEnvId = EnvironmentId.make("remote-vps");
    const remoteThreadId = ThreadId.make("remote-child-1");
    const subagents = [
      makeSubagent(1, {
        title: null,
        prompt: "Audit authentication middleware and verify all edge cases across handlers",
        executedModel: "gpt-5.4-codex",
        connectionRetry: { attempt: 2, maxAttempts: 3, retryDelayMs: 1_000 },
      }),
      makeSubagent(2, {
        childThreadId: null,
        remoteChild: { environmentId: remoteEnvId, threadId: remoteThreadId, label: "Build VPS" },
        model: "claude-sonnet-4-5",
        status: "running",
      }),
      ...Array.from({ length: 5 }, (_, idx) =>
        makeSubagent(idx + 3, {
          model: null,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex-1"),
            model: "fallback-model",
          },
        }),
      ),
    ];
    const { model } = setup();
    const actual = await vi.importActual<typeof import("./composerTelemetryDialog.logic")>(
      "./composerTelemetryDialog.logic",
    );
    mockState.derive.mockImplementation(actual.deriveComposerTelemetryDialogModel);

    const callOrder: string[] = [];
    const onSelectThread = vi.fn((threadId: ThreadId, envId?: EnvironmentId) => {
      callOrder.push(`select:${threadId}:${envId ?? "local"}`);
    });
    const providerTurns = [
      { id: ProviderTurnId.make("turn-1"), status: "completed" as const, ordinal: 1 },
    ];
    const telemetry = {
      turnCount: 2,
      stepCount: 5,
      totalInputTokens: 10_000,
      totalCachedInputTokens: 5_000,
      totalOutputTokens: 1_000,
      totalOutputDurationMs: 2_000,
    };

    await using screen = await render(
      <ComposerTelemetryBar
        telemetry={telemetry}
        providerTurns={providerTurns}
        subagents={subagents}
        onSelectThread={onSelectThread}
      />,
    );
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await screen.getByRole("button").click();

    const dialog = page.getByRole("dialog");
    await expect.element(dialog).toBeVisible();
    expect(mockState.derive).toHaveBeenCalledWith(
      expect.objectContaining({ providerTurns, telemetry }),
    );
    await expect.element(dialog.getByText(/Audit authentication middleware/)).toBeVisible();
    await expect.element(dialog.getByText("gpt-5.4-codex")).toBeVisible();
    await expect.element(dialog.getByText("Retry 2/3")).toBeVisible();
    await expect.element(dialog.getByText("Subagent task 6")).not.toBeInTheDocument();

    await dialog.getByRole("button", { name: /Show 2 more/i }).click();
    await expect.element(dialog.getByText("Subagent task 7")).toBeVisible();
    await expect.element(dialog.getByText("fallback-model").first()).toBeVisible();

    await dialog.getByRole("button", { name: /Subagent task 2/ }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(onSelectThread).toHaveBeenCalledWith(remoteThreadId, remoteEnvId);

    // Direct dialog test verifies close order before select and hides subagents on subagent threads
    callOrder.length = 0;
    const onOpenChange = vi.fn((next: boolean) => {
      callOrder.push(`open:${next}`);
    });
    await screen.rerender(
      <ComposerTelemetryDialog
        open
        onOpenChange={onOpenChange}
        onSelectThread={onSelectThread}
        subagents={subagents}
        model={model}
        now={NOW}
      />,
    );
    await page
      .getByRole("dialog")
      .getByRole("button", { name: /Audit authentication middleware/ })
      .click();
    expect(callOrder).toEqual(["open:false", "select:child-1:local"]);

    await screen.rerender(
      <ComposerTelemetryDialog
        open
        onOpenChange={onOpenChange}
        onSelectThread={onSelectThread}
        isSubagentThread
        subagents={subagents}
        model={model}
        now={NOW}
      />,
    );
    await expect
      .element(page.getByRole("dialog").getByText("Subagent task 2"))
      .not.toBeInTheDocument();
  });

  it("renders turn trend SVG, timing stacked bar, health/anomaly drill-down, and reported vs estimated cost", async () => {
    const { model } = setup({
      turnTrends: [
        {
          turnId: "t1",
          turnOrdinal: 1,
          usedTokens: 60_000,
          maxTokens: 200_000,
          inputTokens: 50_000,
          outputTokens: 2_000,
          cacheHitPercent: 40,
          durationMs: 4_000,
          compacted: false,
          warning: false,
        },
        {
          turnId: "t2",
          turnOrdinal: 2,
          usedTokens: 175_000,
          maxTokens: 200_000,
          inputTokens: 120_000,
          outputTokens: 4_500,
          cacheHitPercent: 82.5,
          durationMs: 9_200,
          compacted: true,
          warning: true,
        },
      ],
      timing: { outputMs: 12_000, toolMs: 8_000, otherMs: 5_000 },
      anomalies: {
        counts: { error: 1, retry: 1, tool_failure: 0, interrupted: 0, failed: 0 },
        items: [
          {
            kind: "error",
            title: "Provider timeout",
            message: "Upstream gateway timed out after 30s",
            turnOrdinal: 2,
            atMs: NOW - 120_000,
          },
          {
            kind: "retry",
            title: "Automatic retry",
            message: "Retried request after transient 502",
            turnOrdinal: 2,
            atMs: NOW - 110_000,
          },
        ],
      },
      cost: {
        reported: { amount: 1.45, currency: "EUR" },
        estimatedCostUsd: 0.99,
        cacheSavingsUsd: 0.42,
      },
    });

    await using screen = await render(
      <ComposerTelemetryDialog open onOpenChange={() => {}} model={model} now={NOW} />,
    );
    const dialog = page.getByRole("dialog");

    // Trend SVG interactive hover & click
    await userEvent.hover(dialog.getByRole("button", { name: /Turn 1/i }));
    await expect.element(dialog.getByText(/Input 50K/)).toBeVisible();
    const turn2Btn = dialog.getByRole("button", { name: /Turn 2/i });
    await turn2Btn.click();
    await expect.element(dialog.getByText(/Input 120K/)).toBeVisible();
    await expect.element(dialog.getByText(/82\.5%/)).toBeVisible();
    await expect.element(dialog.getByText(/Output 4\.5K/)).toBeVisible();
    await expect.element(dialog.getByText(/9\.2s/)).toBeVisible();

    // Timing 3-segment legend
    await expect.element(dialog.getByText("Model", { exact: true })).toBeVisible();
    await expect.element(dialog.getByText("Tools", { exact: true })).toBeVisible();
    await expect.element(dialog.getByText("Approvals & subagents")).toBeVisible();

    // Health anomaly badge & drill-down
    await expect.element(dialog.getByText("Provider timeout")).not.toBeInTheDocument();
    const issueBadge = dialog.getByRole("button", { name: /2 issues/i });
    await issueBadge.click();
    await expect.element(dialog.getByText("Provider timeout")).toBeVisible();
    await expect.element(dialog.getByText("Upstream gateway timed out after 30s")).toBeVisible();
    await expect.element(dialog.getByText("Turn 2 · 2m ago")).toBeVisible();

    // Reported EUR takes precedence over estimated USD; cache savings uses USD
    await expect.element(dialog.getByText(/€1\.45/)).toBeVisible();
    await expect.element(dialog.getByText(/\$0\.99/)).not.toBeInTheDocument();
    await expect.element(dialog.getByText(/Saved \$0\.42/)).toBeVisible();

    // Re-render with healthy state, estimated cost fallback, <2 trends, and 0 timing
    mockState.derive.mockReturnValue(
      makeBaseViewModel({
        turnTrends: [
          {
            turnId: "t1",
            turnOrdinal: 1,
            usedTokens: 40_000,
            maxTokens: 200_000,
            inputTokens: 30_000,
            outputTokens: 1_000,
            cacheHitPercent: 50,
            durationMs: 2_000,
            compacted: false,
            warning: false,
          },
        ],
        timing: { outputMs: 0, toolMs: 0, otherMs: 0 },
        cost: { reported: null, estimatedCostUsd: 0.75, cacheSavingsUsd: null },
      }),
    );
    await screen.rerender(
      <ComposerTelemetryDialog open onOpenChange={() => {}} model={model} now={NOW} />,
    );
    await expect.element(dialog.getByText("Healthy · No tool failures or retries")).toBeVisible();
    await expect.element(dialog.getByText(/\$0\.75/)).toBeVisible();
    await expect.element(dialog.getByText("Approvals & subagents")).not.toBeInTheDocument();
    await expect.element(dialog.getByText("Turn trends")).not.toBeInTheDocument();
    await screen.rerender(
      <ComposerTelemetryDialog
        open
        historyIncomplete
        onOpenChange={() => {}}
        model={model}
        now={NOW}
      />,
    );
    await expect
      .element(dialog.getByText("Healthy · No tool failures or retries"))
      .not.toBeInTheDocument();
    await expect.element(dialog.getByText(/only cover loaded history/)).toBeVisible();
  });
});
