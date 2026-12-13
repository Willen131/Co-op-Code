import {
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ServerProvider,
} from "@coop-code/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  CONTEXT_USAGE_COLOR_CRITICAL,
  CONTEXT_USAGE_COLOR_NORMAL,
  CONTEXT_USAGE_COLOR_WARNING,
} from "./ContextUsageMiniPill";
import { deriveComposerTelemetry } from "./composerTelemetry.logic";
import { deriveComposerTelemetryDialogModel } from "./composerTelemetryDialog.logic";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const DT = DateTime.makeUnsafe("2026-06-01T11:55:00.000Z");

const baseItemFields = (id: string, ordinal: number) => ({
  id: TurnItemId.make(id),
  threadId: ThreadId.make("thread-1"),
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: null,
  completedAt: null,
  updatedAt: DT,
});

function makeProvider(
  instanceId: string,
  driver: string,
  displayName: string,
  usageLimits?: ServerProvider["usageLimits"],
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    displayName,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-06-01T11:59:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...(usageLimits ? { usageLimits } : {}),
  };
}

describe("deriveComposerTelemetryDialogModel", () => {
  it("computes 0.0% cache rate when input tokens exist, context budget, and main/subagent split", () => {
    const model = deriveComposerTelemetry({
      telemetry: {
        turnCount: 3,
        stepCount: 12,
        totalInputTokens: 60_000,
        totalCachedInputTokens: 0,
        totalOutputTokens: 10_000,
        totalOutputDurationMs: 10_000,
        timedOutputTokens: 10_000,
        subagentInputTokens: 25_000,
        subagentCachedInputTokens: 0,
        subagentOutputTokens: 5_000,
        subagentCount: 2,
      },
      contextWindow: { usedTokens: 142_200, maxTokens: 200_000 },
    });

    const dialog = deriveComposerTelemetryDialogModel({
      model,
      contextWindow: {
        usedTokens: 142_200,
        maxTokens: 200_000,
        autoCompactThreshold: 170_000,
      },
      now: NOW,
    });

    expect(dialog.cacheHitRateLabel).toBe("0.0%");
    expect(dialog.context.tone).toBe("warning");
    expect(dialog.context.fillColor).toBe(CONTEXT_USAGE_COLOR_WARNING);
    expect(dialog.context.precisePercentLabel).toBe("71.1%");
    expect(dialog.context.bufferTokens).toBe(30_000);
    expect(dialog.context.untilAutoCompactTokens).toBe(27_800);

    expect(dialog.tokenBreakdown.showSubagentSplit).toBe(true);
    expect(dialog.tokenBreakdown.ownershipRows.map((row) => [row.id, row.tokens])).toEqual([
      ["main_thread", 70_000],
      ["subagents", 30_000],
    ]);

    const subagentDialog = deriveComposerTelemetryDialogModel({
      model: deriveComposerTelemetry({
        telemetry: {
          turnCount: 1,
          stepCount: 1,
          totalInputTokens: 0,
          totalCachedInputTokens: 0,
          totalOutputTokens: 0,
          totalOutputDurationMs: 0,
          subagentInputTokens: 10_000,
          subagentOutputTokens: 500,
        },
        isSubagentThread: true,
      }),
      isSubagentThread: true,
      now: NOW,
    });
    expect(subagentDialog.cacheHitRateLabel).toBeNull();
    expect(subagentDialog.tokenBreakdown.showSubagentSplit).toBe(false);
  });

  it("extracts usage limit windows with remaining-percent color tiers and reset countdowns", () => {
    const codex = makeProvider("codex-1", "codex", "Codex", {
      checkedAt: "2026-06-01T11:59:00.000Z",
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "5h window",
          usedPercent: 40,
          resetsAt: "2026-06-01T14:30:00.000Z",
        },
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 80,
          resetsAt: "2026-06-03T12:00:00.000Z",
        },
      ],
    });
    const claude = makeProvider("claude-1", "claudeAgent", "Claude", {
      checkedAt: "2026-06-01T11:59:00.000Z",
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "5h limit",
          usedPercent: 90,
          resetsAt: "2026-06-01T12:45:00.000Z",
        },
      ],
    });

    const dialog = deriveComposerTelemetryDialogModel({
      model: deriveComposerTelemetry({}),
      activeProviderInstanceId: codex.instanceId,
      providers: [codex, claude],
      usageLimitSources: [],
      now: NOW,
    });

    expect(dialog.usageLimits.cards).toHaveLength(3);
    expect(dialog.usageLimits.cards[0]).toMatchObject({
      windowLabel: "5h window",
      remainingPercent: 60,
      tone: "normal",
      fillColor: CONTEXT_USAGE_COLOR_NORMAL,
      resetsLabel: "resets in 2h 30m",
      showProviderLabel: true,
    });
    expect(dialog.usageLimits.cards[1]).toMatchObject({
      windowLabel: "Weekly",
      remainingPercent: 20,
      tone: "warning",
      fillColor: CONTEXT_USAGE_COLOR_WARNING,
      resetsLabel: "resets in 2d 0h",
    });
    expect(dialog.usageLimits.cards[2]).toMatchObject({
      windowLabel: "5h limit",
      remainingPercent: 10,
      tone: "critical",
      fillColor: CONTEXT_USAGE_COLOR_CRITICAL,
      resetsLabel: "resets in 45m",
    });
  });

  it("classifies tool distribution across 4 buckets and summarizes skills and compaction", () => {
    const turnItems: OrchestrationV2TurnItem[] = [
      {
        ...baseItemFields("item-1", 1),
        type: "user_message",
        creationSource: "web",
        createdBy: "user",
        messageId: MessageId.make("msg-1"),
        inputIntent: "turn_start",
        text: "Please use $brainstorming to plan this change",
        attachments: [],
      },
      { ...baseItemFields("item-2", 2), type: "file_search", pattern: "telemetry", results: [] },
      { ...baseItemFields("item-3", 3), type: "command_execution", input: "vp test", output: "ok" },
      {
        ...baseItemFields("item-4", 4),
        type: "file_change",
        fileName: "src/app.ts",
        additions: 18,
        deletions: 4,
      },
      {
        ...baseItemFields("item-5", 5),
        type: "dynamic_tool",
        toolName: "mcp_github_get_pr",
        input: { number: 42 },
        output: { title: "PR" },
      },
      {
        ...baseItemFields("item-6", 6),
        type: "subagent",
        subagentId: NodeId.make("sub-1"),
        origin: "app_owned",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex-1"),
        childThreadId: null,
        prompt: "inspect",
        result: "done",
      },
      {
        ...baseItemFields("item-7", 7),
        type: "compaction",
        driver: ProviderDriverKind.make("codex"),
        beforeTokenCount: 150_000,
        afterTokenCount: 45_000,
      },
    ];
    const subagents: OrchestrationV2Subagent[] = [
      {
        id: NodeId.make("sub-1"),
        threadId: ThreadId.make("thread-1"),
        runId: null,
        parentNodeId: NodeId.make("root"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex-1"),
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "inspect",
        title: "Scout",
        model: null,
        status: "completed",
        result: "done",
        startedAt: null,
        completedAt: null,
        updatedAt: DT,
      },
    ];

    const dialog = deriveComposerTelemetryDialogModel({
      model: deriveComposerTelemetry({ turnItems }),
      turnItems,
      subagents,
      skills: [
        {
          name: "brainstorming",
          displayName: "Brainstorming",
          path: "/skills/brainstorming/SKILL.md",
          enabled: true,
        },
        { name: "disabled-skill", path: "/skills/disabled/SKILL.md", enabled: false },
      ],
      now: NOW,
    });

    expect(dialog.toolDistribution.map((bucket) => [bucket.id, bucket.count])).toEqual([
      ["file_read_search", 1],
      ["terminal_commands", 1],
      ["code_edits_writes", 1],
      ["subagents_mcp", 2],
    ]);
    expect(dialog.toolDistribution[2]).toMatchObject({ additions: 18, deletions: 4 });
    expect(dialog.skillsAndCompaction.enabledSkillNames).toEqual(["Brainstorming"]);
    expect(dialog.skillsAndCompaction.triggeredSkillNames).toEqual(["Brainstorming"]);
    expect(dialog.skillsAndCompaction.latestCompaction).toEqual({
      beforeTokenCount: 150_000,
      afterTokenCount: 45_000,
      savedTokens: 105_000,
      savedPercentLabel: "70%",
    });
  });
});
