import {
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  RuntimeRequestId,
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
const at = (offset: number) => DateTime.makeUnsafe(NOW - 10_000 + offset);
const base = { model: deriveComposerTelemetry({}), now: NOW };
const retry = { attempt: 1, maxAttempts: 3, retryDelayMs: 100 };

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
    const child = {
      ...subagents[0]!,
      startedAt: at(100),
      completedAt: at(500),
      status: "failed" as const,
      connectionRetry: retry,
      resultOmitted: true as const,
    };
    const failed = deriveComposerTelemetryDialogModel({
      ...base,
      turnItems,
      subagents: [child, child],
    });
    expect(failed.subagentRows).toEqual([{ subagent: child, durationMs: 400 }]);
    expect(failed.toolDistribution[3]).toMatchObject({
      count: 2,
      failedCount: 1,
      omittedCount: 1,
      tools: expect.arrayContaining([expect.objectContaining({ name: "subagent", count: 1 })]),
      topObjects: expect.arrayContaining([
        expect.objectContaining({ label: "Scout", status: "failed" }),
      ]),
    });
    expect(failed.anomalies.counts).toMatchObject({ failed: 1, retry: 1, tool_failure: 0 });
    const unnamed = deriveComposerTelemetryDialogModel({
      ...base,
      subagents: [{ ...child, title: null, prompt: "", result: null }],
    });
    expect(unnamed.anomalies.items).toContainEqual(
      expect.objectContaining({ kind: "failed", title: "", message: "" }),
    );
    expect(
      deriveComposerTelemetryDialogModel({ ...base, isSubagentThread: true, subagents: [child] })
        .subagentRows,
    ).toEqual([]);
  });

  it("keeps unmeasured compactions, links turns and warns only at cache thresholds", () => {
    const turn = (ordinal: number, cachedInputTokens: number, inputTokens = 10000) => ({
      id: ProviderTurnId.make(String(ordinal)),
      ordinal,
      status: "completed" as const,
      tokenUsage: {
        usedTokens: 30000,
        maxTokens: 60000,
        updatedAt: "2026-06-01T11:55:00Z",
        inputTokens,
        cachedInputTokens,
      },
    });
    const compact = {
      ...baseItemFields("c", 22),
      type: "compaction" as const,
      driver: null,
      providerTurnId: turn(4, 0).id,
    };
    const dialog = deriveComposerTelemetryDialogModel({
      ...base,
      providerTurns: [
        turn(6, 3999),
        turn(3, 9000),
        {
          ...turn(4, 9000),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 10000,
            cachedInputTokens: 6500,
            outputTokens: 8,
            hasSubagents: false,
          },
        },
        turn(5, 4000, 9999),
        turn(7, 4000),
        {
          ...turn(9, 2000),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 50000,
            outputTokens: 8,
            hasSubagents: false,
          },
        },
        { id: ProviderTurnId.make("empty"), ordinal: 8, status: "pending" },
      ],
      turnItems: [
        { ...compact, id: TurnItemId.make("last"), ordinal: 23, trigger: "auto" },
        { ...compact, id: TurnItemId.make("running"), ordinal: 24, status: "running" },
        {
          ...compact,
          trigger: "manual",
          beforeTokenCount: 200,
          afterTokenCount: 50,
          summary: "first",
          completedAt: at(100),
        },
      ],
    });
    expect(dialog.compactionHistory).toMatchObject([
      {
        trigger: "manual",
        turnOrdinal: 4,
        completedAtMs: NOW - 9900,
        summary: "first",
        savedTokens: 150,
        savedPercentLabel: "75%",
      },
      { trigger: "auto", savedTokens: null },
    ]);
    expect(dialog.skillsAndCompaction.latestCompaction).toMatchObject({
      beforeTokenCount: null,
      savedTokens: null,
    });
    expect(dialog.turnTrends.map((t) => [t.turnOrdinal, t.warning])).toEqual([
      [3, false],
      [4, true],
      [5, false],
      [6, true],
      [7, false],
      [9, false],
    ]);
    expect(dialog.turnTrends.at(-1)?.cacheHitPercent).toBeNull();
    expect(dialog.turnTrends[1]).toMatchObject({
      usedTokens: 30000,
      outputTokens: 8,
      cacheHitPercent: 65,
      compacted: true,
    });
  });

  it("counts exact skill invocations once per item across path formats", () => {
    const dialog = deriveComposerTelemetryDialogModel({
      ...base,
      skills: ["plan", "planner", "idle"].map((name) => ({
        name,
        enabled: true,
        path: "/F:/Skills/" + name + "/SKILL.md",
      })),
      turnItems: [
        {
          ...baseItemFields("u", 1),
          type: "user_message",
          creationSource: "web",
          createdBy: "user",
          messageId: MessageId.make("m"),
          inputIntent: "turn_start",
          text: "$planner /planner, $plan-b /plan/other https://example.org/idle",
          attachments: [],
        },
        {
          ...baseItemFields("d", 2),
          type: "dynamic_tool",
          toolName: "Skill",
          input: { skill: "planner", args: "idle" },
        },
        {
          ...baseItemFields("r", 3),
          type: "dynamic_tool",
          toolName: "Read",
          input: { file_path: "f:\\skills\\plan\\skill.md" },
        },
        {
          ...baseItemFields("c", 4),
          type: "command_execution",
          input: "Get-Content 'F:\\Skills\\planner\\SKILL.md'",
        },
        {
          ...baseItemFields("c2", 5),
          type: "command_execution",
          input: "cat /tmp/F:/skills/idle/SKILL.md.bak",
        },
        {
          ...baseItemFields("w", 6),
          type: "dynamic_tool",
          toolName: "Write",
          input: { file_path: "F:/skills/idle/SKILL.md" },
        },
        {
          ...baseItemFields("c3", 7),
          type: "command_execution",
          input: "echo F:/skills/idle/SKILL.md",
        },
      ],
    });
    expect(dialog.skillRows.map((r) => [r.skill.name, r.count])).toEqual([
      ["planner", 3],
      ["plan", 1],
      ["idle", 0],
    ]);
  });

  it("groups edits, MCP services and searches and prioritizes failed commands in the top five", () => {
    const dialog = deriveComposerTelemetryDialogModel({
      ...base,
      turnItems: [
        ...Array.from({ length: 7 }, (_, i) => ({
          ...baseItemFields("cmd" + i, i),
          type: "command_execution" as const,
          input: "cmd " + i,
          output: "x".repeat(i === 5 ? 1000 : 1),
          outputOmitted: i === 6,
          exitCode: i === 6 ? 2 : 0,
          startedAt: at(0),
          completedAt: at(i === 4 ? 900 : i === 5 ? 1 : 50),
        })),
        { ...baseItemFields("e", 7), type: "file_change", fileName: "a", additions: 5 },
        { ...baseItemFields("f", 8), type: "file_change", fileName: "a", deletions: 2 },
        { ...baseItemFields("g", 9), type: "file_change", fileName: "b" },
        { ...baseItemFields("g", 9), type: "file_change", fileName: "b" },
        {
          ...baseItemFields("m", 10),
          type: "dynamic_tool",
          toolName: "read",
          toolSource: { name: "Docs", key: "docs", kind: "integration" },
          input: {},
          outputOmitted: true,
        },
        {
          ...baseItemFields("r", 11),
          type: "dynamic_tool",
          toolName: "Read",
          input: { path: "src/a" },
        },
      ],
    });
    const [read, commands, edits, mcp] = dialog.toolDistribution;
    expect(read?.topObjects[0]).toMatchObject({ label: "src/a", fileCount: 1 });
    expect(commands).toMatchObject({ count: 7, failedCount: 1, omittedCount: 1 });
    expect(commands?.topObjects).toHaveLength(5);
    expect(commands?.topObjects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ exitCode: 2, status: "failed" }),
        expect.objectContaining({ durationMs: 900 }),
        expect.objectContaining({ label: "cmd 5" }),
      ]),
    );
    expect(edits).toMatchObject({ count: 3, fileCount: 2, additions: 5, deletions: 2 });
    expect(edits?.topObjects[0]).toMatchObject({
      label: "a",
      count: 2,
      additions: 5,
      deletions: 2,
    });
    expect(mcp).toMatchObject({ omittedCount: 1, tools: [{ name: "Docs" }] });
    expect(dialog.toolDistribution.reduce((sum, b) => sum + b.percent, 0)).toBeCloseTo(100);
    expect(dialog.anomalies.counts.tool_failure).toBe(1);
  });

  it("keeps the latest tool status and orders compactions by completion across pages", () => {
    const compact = { type: "compaction" as const, driver: null };
    const tool = { type: "command_execution" as const, input: "check" };
    const dialog = deriveComposerTelemetryDialogModel({
      ...base,
      turnItems: [
        { ...baseItemFields("active", 5), ...tool, status: "running", startedAt: at(9000) },
        { ...baseItemFields("latest", 3), ...compact, completedAt: at(8000) },
        {
          ...baseItemFields("earlier", 4),
          ...compact,
          completedAt: at(6000),
          beforeTokenCount: 80,
        },
        { ...baseItemFields("old", 1), ...tool, completedAt: at(1000), exitCode: 2 },
      ],
    });
    expect(dialog.compactionHistory.map((row) => row.id)).toEqual(["earlier", "latest"]);
    expect(dialog.skillsAndCompaction.latestCompaction?.beforeTokenCount).toBeNull();
    expect(dialog.toolDistribution[1]?.topObjects[0]).toMatchObject({
      status: "running",
      exitCode: null,
      failedCount: 1,
    });
  });

  it("uses measured output and waits from the same loaded history window", () => {
    const turn = {
      id: ProviderTurnId.make("recent"),
      ordinal: 9,
      status: "completed" as const,
      startedAt: at(5000),
      completedAt: at(10000),
      tokenUsage: { usedTokens: 30, outputDurationMs: 900, updatedAt: "2026-06-01T12:00:00Z" },
      turnTokenUsage: {
        usageScope: "main_agent" as const,
        usageStatus: "complete" as const,
        inputTokens: 20,
        outputTokens: 10,
        outputDurationMs: 1000,
        hasSubagents: false,
      },
    };
    const telemetry = {
      turnCount: 1,
      stepCount: 1,
      totalInputTokens: 20,
      totalCachedInputTokens: 0,
      totalOutputTokens: 10,
      totalOutputDurationMs: 50000,
    };
    const input = {
      ...base,
      providerTurns: [turn, turn],
      turnItems: [
        {
          ...baseItemFields("older", 1),
          type: "command_execution" as const,
          input: "old",
          startedAt: at(0),
          completedAt: at(4000),
        },
        {
          ...baseItemFields("recent", 2),
          type: "command_execution" as const,
          input: "new",
          startedAt: at(5000),
          completedAt: at(7000),
        },
        {
          ...baseItemFields("unloaded", 3),
          type: "command_execution" as const,
          input: "foreign",
          providerTurnId: ProviderTurnId.make("unloaded"),
          startedAt: at(7000),
          completedAt: at(8000),
        },
      ],
    };
    const expected = { outputMs: 1000, toolMs: 2000, otherMs: null };
    expect(
      deriveComposerTelemetryDialogModel({
        ...input,
        model: { ...input.model, totalOutputDurationMs: 1200 },
        telemetry: { ...telemetry, totalOutputDurationMs: 0 },
      }).timing.outputMs,
    ).toBe(1200);
    expect(
      deriveComposerTelemetryDialogModel({ ...input, telemetry, historyIncomplete: true }).timing,
    ).toEqual(expected);
    expect(
      deriveComposerTelemetryDialogModel({ ...input, telemetry: { ...telemetry, turnCount: 2 } })
        .timing,
    ).toEqual(expected);
    expect(
      deriveComposerTelemetryDialogModel({
        ...input,
        telemetry,
        historyIncomplete: true,
        providerTurns: [
          {
            id: turn.id,
            ordinal: 9,
            status: "completed",
            startedAt: at(5000),
            completedAt: at(10000),
          },
        ],
      }).timing,
    ).toEqual({ ...expected, outputMs: null });
  });

  it("unions concurrent waits, caps timing and distinguishes retries from terminal events", () => {
    const id = ProviderTurnId.make("turn");
    const telemetry = {
      turnCount: 1,
      stepCount: 1,
      totalInputTokens: 0,
      totalCachedInputTokens: 0,
      totalOutputTokens: 10,
      totalOutputDurationMs: 2000,
      estimatedCostUsd: 0.2,
      cacheSavingsUsd: 0,
    };
    const failure = {
      class: "transport_error" as const,
      message: "offline",
      code: null,
      retryable: true,
    };
    const dialog = deriveComposerTelemetryDialogModel({
      ...base,
      telemetry,
      contextWindow: { cost: { amount: 1, currency: "EUR" } },
      providerTurns: [
        { id, ordinal: 2, status: "interrupted", startedAt: at(0), completedAt: at(10000) },
      ],
      turnItems: [
        {
          ...baseItemFields("a", 1),
          type: "command_execution",
          input: "cmd",
          startedAt: at(0),
          completedAt: at(4000),
        },
        {
          ...baseItemFields("b", 2),
          type: "dynamic_tool",
          toolName: "read",
          input: {},
          startedAt: at(3000),
          completedAt: at(5000),
        },
        {
          ...baseItemFields("c", 3),
          type: "approval_request",
          requestKind: "command",
          requestId: RuntimeRequestId.make("req"),
          startedAt: at(4000),
          completedAt: at(8000),
        },
        {
          ...baseItemFields("d", 4),
          type: "error",
          failure,
          retry,
          title: "Network",
          providerTurnId: id,
        },
        { ...baseItemFields("e", 5), type: "error", failure },
      ],
    });
    expect(dialog.timing).toEqual({ outputMs: 2000, toolMs: 5000, otherMs: 3000 });
    const capped = deriveComposerTelemetryDialogModel({
      ...base,
      telemetry,
      providerTurns: [
        { id, ordinal: 2, status: "completed", startedAt: at(0), completedAt: at(3000) },
      ],
      turnItems: [
        {
          ...baseItemFields("cap", 1),
          type: "command_execution",
          input: "cmd",
          startedAt: at(0),
          completedAt: at(3000),
        },
        {
          ...baseItemFields("bad", 2),
          type: "command_execution",
          input: "cmd",
          startedAt: at(9000),
          completedAt: at(0),
        },
      ],
    });
    expect(capped.timing).toEqual({ outputMs: 2000, toolMs: 1000, otherMs: null });
    expect(dialog.anomalies.counts).toMatchObject({ retry: 1, error: 1, interrupted: 1 });
    expect(dialog.anomalies.items).toContainEqual(
      expect.objectContaining({ kind: "interrupted", title: "", message: "", turnOrdinal: 2 }),
    );
    expect(dialog.anomalies.items).toContainEqual(
      expect.objectContaining({
        title: "Network",
        turnOrdinal: 2,
        kind: "retry",
        message: "offline",
        atMs: DateTime.toEpochMillis(DT),
      }),
    );
    expect(dialog.cost).toEqual({
      reported: { amount: 1, currency: "EUR" },
      estimatedCostUsd: 0.2,
      cacheSavingsUsd: 0,
    });
    expect(deriveComposerTelemetryDialogModel(base).cost).toEqual({
      reported: null,
      estimatedCostUsd: null,
      cacheSavingsUsd: null,
    });
  });
});
