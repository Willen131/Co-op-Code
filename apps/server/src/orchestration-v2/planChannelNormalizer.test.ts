import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  PlanId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2PlanStep,
  type OrchestrationV2Run,
} from "@coop-code/contracts";
import * as DateTime from "effect/DateTime";

import {
  arePlanStepSnapshotsEqual,
  mergePlanChannelSteps,
  normalizeAcpPlanChannelEntries,
  normalizePlanChannelFromToolItem,
  resolveTodoPlanMergeBaseline,
} from "./planChannelNormalizer.ts";

describe("planChannelNormalizer", () => {
  it("normalizes direct and namespaced task_plan calls", () => {
    const names = [
      "task_plan",
      "mcp__coop-code__task_plan",
      "mcp_coop-code_task_plan",
      "Run mcp_coop-code_task_plan",
      "mcp__custom__task_plan",
    ];
    for (const toolName of names) {
      const result = normalizePlanChannelFromToolItem({
        toolName,
        input: {
          mode: "replace",
          explanation: "Phase 1",
          steps: [
            { id: "s1", title: "Inspect server", status: "completed" },
            { id: "s2", title: "Apply patch", status: "in_progress" },
            { id: "s3", title: "Verify tests", status: "pending" },
          ],
        },
      });
      assert.isNotNull(result);
      assert.equal(result?.channel, "task_plan");
      assert.equal(result?.mode, "replace");
      assert.equal(result?.explanation, "Phase 1");
      assert.deepEqual(result?.steps, [
        { id: "s1", text: "Inspect server", status: "completed" },
        { id: "s2", text: "Apply patch", status: "running" },
        { id: "s3", text: "Verify tests", status: "pending" },
      ]);
    }
  });

  it("unwraps coop_tool_call gateway payloads including stringified args and alias keys", () => {
    const cases = [
      {
        toolName: "mcp__coop-code__coop_tool_call",
        input: {
          tool: "task_plan",
          args: JSON.stringify({
            mode: "merge",
            steps: [{ id: "1", title: "Read files", status: "completed" }],
          }),
        },
      },
      {
        toolName: "Run mcp__coop-code__coop_tool_call",
        input: JSON.stringify({
          tool: "mcp__coop-code__task_plan",
          arguments: JSON.stringify({
            mode: "merge",
            steps: [{ id: "1", title: "Read files", status: "done" }],
          }),
        }),
      },
      {
        toolName: "coop_tool_call",
        input: {
          tool: "custom__task_plan",
          params: {
            mode: "merge",
            steps: [{ id: "1", title: "Read files", status: "completed" }],
          },
        },
      },
    ];
    for (const input of cases) {
      const result = normalizePlanChannelFromToolItem(input);
      assert.isNotNull(result);
      assert.equal(result?.channel, "task_plan");
      assert.equal(result?.mode, "merge");
      assert.deepEqual(result?.steps, [{ id: "1", text: "Read files", status: "completed" }]);
    }

    assert.isNull(
      normalizePlanChannelFromToolItem({
        toolName: "mcp__coop-code__coop_tool_call",
        input: { tool: "preview_open", args: { url: "http://localhost:3000" } },
      }),
    );
  });

  it("normalizes ACP plan entries with field fallbacks and filters cancelled entries", () => {
    const steps = normalizeAcpPlanChannelEntries([
      { content: "  Inspect schema  ", status: "completed", id: "p1" },
      { title: "Wire adapter", status: "inProgress" },
      { text: "Drop obsolete work", status: "cancelled" },
      { step: "Also drop canceled", status: "canceled" },
      { step: "Run verification", status: "running" },
      { text: "Ship release", status: "pending" },
    ]);
    assert.deepEqual(steps, [
      { id: "p1", text: "Inspect schema", status: "completed" },
      { id: "acp-step-2", text: "Wire adapter", status: "running" },
      { id: "acp-step-5", text: "Run verification", status: "running" },
      { id: "acp-step-6", text: "Ship release", status: "pending" },
    ]);
  });

  it("normalizes TodoWrite variants using content and filters cancelled items safely", () => {
    for (const toolName of ["TodoWrite", "todo_write", "todowrite", "write_todos"]) {
      const result = normalizePlanChannelFromToolItem({
        toolName,
        input: {
          todos: [
            { id: "t1", content: "Inspect server", activeForm: "Inspecting", status: "completed" },
            { id: "t2", content: "Old branch cleanup", status: "cancelled" },
            { id: "t3", content: "Old typo check", status: "canceled" },
            { id: "t4", content: "Write unit tests", activeForm: "Writing", status: "in_progress" },
          ],
        },
      });
      assert.isNotNull(result);
      assert.equal(result?.channel, "todo_write");
      assert.equal(result?.mode, "replace");
      assert.deepEqual(result?.steps, [
        { id: "t1", text: "Inspect server", status: "completed" },
        { id: "t4", text: "Write unit tests", status: "running" },
      ]);
    }

    const allCancelled = normalizePlanChannelFromToolItem({
      toolName: "TodoWrite",
      input: {
        todos: [
          { id: "c1", content: "Abandoned task", status: "cancelled" },
          { id: "c2", content: "Also dropped", status: "canceled" },
        ],
      },
    });
    assert.isNotNull(allCancelled);
    assert.deepEqual(allCancelled?.steps, []);
  });

  it("keeps Codex update_plan normalization compatible", () => {
    const result = normalizePlanChannelFromToolItem({
      toolName: "update_plan",
      input: {
        explanation: "Codex rollout",
        plan: [
          { step: "Audit callers", status: "completed" },
          { step: "Patch ingestor", status: "in_progress" },
          { step: "Run checks", status: "pending" },
        ],
      },
    });
    assert.isNotNull(result);
    assert.equal(result?.channel, "update_plan");
    assert.equal(result?.explanation, "Codex rollout");
    assert.deepEqual(result?.steps, [
      { id: "1", text: "Audit callers", status: "completed" },
      { id: "2", text: "Patch ingestor", status: "running" },
      { id: "3", text: "Run checks", status: "pending" },
    ]);
  });

  it("compares plan snapshots by normalized text and status regardless of positional IDs", () => {
    const left: ReadonlyArray<OrchestrationV2PlanStep> = [
      { id: "1", text: "Inspect server", status: "completed" },
      { id: "2", text: "Run   tests", status: "running" },
    ];
    const sameContentDifferentIds: ReadonlyArray<OrchestrationV2PlanStep> = [
      { id: "acp-step-1", text: " Inspect server ", status: "completed" },
      { id: "todo-2", text: "Run tests", status: "running" },
    ];
    const changedStatus: ReadonlyArray<OrchestrationV2PlanStep> = [
      { id: "1", text: "Inspect server", status: "completed" },
      { id: "2", text: "Run tests", status: "completed" },
    ];
    assert.isTrue(arePlanStepSnapshotsEqual(left, sameContentDifferentIds));
    assert.isFalse(arePlanStepSnapshotsEqual(left, changedStatus));
  });

  it("replaces and merges plans without doubling step counts", () => {
    const existing: ReadonlyArray<OrchestrationV2PlanStep> = [
      { id: "1", text: "Read code", status: "completed" },
      { id: "2", text: "Implement normalizer", status: "running" },
      { id: "3", text: "Wire ingestor", status: "pending" },
      { id: "4", text: "Add tests", status: "pending" },
    ];

    const replaced = mergePlanChannelSteps(existing, {
      mode: "replace",
      steps: [
        { id: "r1", text: "Read code", status: "completed" },
        { id: "r2", text: "Implement normalizer", status: "completed" },
        { id: "r3", text: "Wire ingestor", status: "running" },
        { id: "r4", text: "Add tests", status: "pending" },
      ],
    });
    assert.equal(replaced.length, 4);
    assert.equal(replaced[1]?.status, "completed");
    assert.equal(replaced[2]?.status, "running");

    const mergeFromNoIds = normalizePlanChannelFromToolItem({
      toolName: "task_plan",
      input: {
        mode: "merge",
        steps: [
          { title: "Implement normalizer", status: "completed" },
          { title: "Wire ingestor", status: "in_progress" },
        ],
      },
    });
    assert.isNotNull(mergeFromNoIds);
    const merged = mergePlanChannelSteps(existing, mergeFromNoIds!);
    assert.equal(merged.length, 4);
    assert.deepEqual(
      merged.map(({ id, text, status }) => ({ id, text, status })),
      [
        { id: "1", text: "Read code", status: "completed" },
        { id: "2", text: "Implement normalizer", status: "completed" },
        { id: "3", text: "Wire ingestor", status: "running" },
        { id: "4", text: "Add tests", status: "pending" },
      ],
    );
  });

  it("normalizes update_steps with skipped filtering and failed status mapping", () => {
    const result = normalizePlanChannelFromToolItem({
      toolName: "update_steps",
      input: {
        explanation: "Stage 2A",
        steps: [
          { title: "Inspect", status: "done" },
          { text: "Skip obsolete", status: "skipped" },
          { content: "Run check", status: "failed" },
          { step: "Handle err", status: "error" },
          { title: "Stop early", status: "interrupted" },
          { title: "Follow up", status: "in_progress" },
        ],
      },
    });
    assert.isNotNull(result);
    assert.equal(result?.channel, "update_steps");
    assert.equal(result?.tool, "update_steps");
    assert.equal(result?.mode, "replace");
    assert.equal(result?.explanation, "Stage 2A");
    assert.deepEqual(result?.steps, [
      { id: "1", text: "Inspect", status: "completed" },
      { id: "3", text: "Run check", status: "failed" },
      { id: "4", text: "Handle err", status: "failed" },
      { id: "5", text: "Stop early", status: "failed" },
      { id: "6", text: "Follow up", status: "running" },
    ]);

    const fallbackPlan = normalizePlanChannelFromToolItem({
      toolName: "update_steps",
      input: { plan: [{ step: "Fallback step", status: "pending" }] },
    });
    assert.deepEqual(fallbackPlan?.steps, [{ id: "1", text: "Fallback step", status: "pending" }]);

    const allSkipped = normalizePlanChannelFromToolItem({
      toolName: "update_steps",
      input: {
        steps: [
          { title: "Drop A", status: "skipped" },
          { title: "Drop B", status: "cancelled" },
        ],
      },
    });
    assert.isNotNull(allSkipped);
    assert.equal(allSkipped?.channel, "update_steps");
    assert.deepEqual(allSkipped?.steps, []);
  });

  it("resolves cross-run merge baseline within freshContext boundary and excludes settled/rolled_back/superseded plans", () => {
    const now = DateTime.makeUnsafe("2026-12-12T00:00:00Z");
    const threadId = ThreadId.make("thread:baseline");
    const instanceId = ProviderInstanceId.make("codex");
    const makeRun = (
      ordinal: number,
      overrides: Partial<OrchestrationV2Run> = {},
    ): OrchestrationV2Run => ({
      id: RunId.make(`run:${ordinal}`),
      threadId,
      ordinal,
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "gpt-5.4" },
      providerThreadId: null,
      userMessageId: MessageId.make(`msg:${ordinal}`),
      rootNodeId: NodeId.make(`node:${ordinal}`),
      activeAttemptId: null,
      status: "completed",
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    });
    const makePlan = (
      id: string,
      runId: RunId,
      steps: ReadonlyArray<OrchestrationV2PlanStep>,
      overrides: Partial<Extract<OrchestrationV2PlanArtifact, { readonly kind: "todo_list" }>> = {},
    ): Extract<OrchestrationV2PlanArtifact, { readonly kind: "todo_list" }> => ({
      id: PlanId.make(id),
      threadId,
      runId,
      nodeId: NodeId.make(`plan-node:${id}`),
      kind: "todo_list",
      status: "active",
      steps: [...steps],
      ...overrides,
    });

    const run1 = makeRun(1);
    const run2 = makeRun(2, { status: "running", completedAt: null });
    const plan1 = makePlan(
      "p1",
      run1.id,
      [
        { id: "1", text: "Step 1", status: "completed" },
        { id: "2", text: "Step 2", status: "pending" },
      ],
      { explanation: "Carry over" },
    );

    const merged = resolveTodoPlanMergeBaseline({
      mode: "merge",
      plans: [plan1],
      runs: [run1, run2],
      currentRunId: run2.id,
    });
    assert.isUndefined(merged.currentRunPlan);
    assert.equal(merged.baselinePlan?.id, plan1.id);
    assert.equal(merged.explanation, "Carry over");
    assert.equal(merged.existingSteps?.length, 2);

    const replaced = resolveTodoPlanMergeBaseline({
      mode: "replace",
      plans: [plan1],
      runs: [run1, run2],
      currentRunId: run2.id,
    });
    assert.isUndefined(replaced.baselinePlan);

    const freshCurrent = makeRun(2, { freshContext: true, status: "running", completedAt: null });
    assert.isUndefined(
      resolveTodoPlanMergeBaseline({
        mode: "merge",
        plans: [plan1],
        runs: [run1, freshCurrent],
        currentRunId: freshCurrent.id,
      }).baselinePlan,
    );

    const freshBoundary = makeRun(2, { freshContext: true });
    const run3 = makeRun(3, { status: "running", completedAt: null });
    assert.isUndefined(
      resolveTodoPlanMergeBaseline({
        mode: "merge",
        plans: [plan1],
        runs: [run1, freshBoundary, run3],
        currentRunId: run3.id,
      }).baselinePlan,
    );

    const rolledBackFresh = makeRun(2, { freshContext: true, status: "rolled_back" });
    assert.equal(
      resolveTodoPlanMergeBaseline({
        mode: "merge",
        plans: [plan1],
        runs: [run1, rolledBackFresh, run3],
        currentRunId: run3.id,
      }).baselinePlan?.id,
      plan1.id,
    );

    const rolledBackRun1 = makeRun(1, { status: "rolled_back" });
    assert.isUndefined(
      resolveTodoPlanMergeBaseline({
        mode: "merge",
        plans: [plan1],
        runs: [rolledBackRun1, run2],
        currentRunId: run2.id,
      }).baselinePlan,
    );

    const supersededPlan1 = makePlan("p1-sup", run1.id, plan1.steps, { status: "superseded" });
    assert.isUndefined(
      resolveTodoPlanMergeBaseline({
        mode: "merge",
        plans: [supersededPlan1],
        runs: [run1, run2],
        currentRunId: run2.id,
      }).baselinePlan,
    );

    const completedRun2 = makeRun(2);
    const completedPlan2 = makePlan("p2-done", completedRun2.id, [
      { id: "1", text: "Step 1", status: "completed" },
      { id: "2", text: "Step 2", status: "completed" },
    ]);
    assert.isUndefined(
      resolveTodoPlanMergeBaseline({
        mode: "merge",
        plans: [plan1, completedPlan2],
        runs: [run1, completedRun2, run3],
        currentRunId: run3.id,
      }).baselinePlan,
    );
  });
});
