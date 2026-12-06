import { assert, it } from "@effect/vitest";
import {
  type AgentPreset,
  formatRelayIndexThreadTag,
  formatRelayRootThreadTag,
  ProviderInstanceId,
  THREAD_TAG_RELAY_NEEDED,
  ThreadId,
} from "@coop-code/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { isProtectedByRelayChain } from "../storageCleanup.ts";
import { mergePresetTaskPrompt } from "./OrchestratorMcpService.ts";

const makePreset = (overrides: Partial<AgentPreset> = {}): AgentPreset => ({
  id: "sec-audit",
  name: "Security Audit",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  readOnly: true,
  maxContextTokens: 64_000,
  maxTurnsFallback: 15,
  instructions: "Check OWASP issues only.",
  skills: ["security-check"],
  ...overrides,
});

it("merges preset instructions, deduplicated skills union, and task while allowing blank instructions", () => {
  const merged = mergePresetTaskPrompt(makePreset(), {
    task: "Inspect auth middleware",
    skills: ["security-check", "git-diff"],
  });
  assert.strictEqual(
    merged,
    "Check OWASP issues only.\n\nActivate and follow these skills: `security-check`, `git-diff`.\n\nInspect auth middleware",
  );

  const blankInstructions = mergePresetTaskPrompt(makePreset({ instructions: "   ", skills: [] }), {
    task: "Quick check",
  });
  assert.strictEqual(blankInstructions, "Quick check");
});

it("protects shared relay worktrees while relay chain or parent is unsettled and releases after settlement", () => {
  const settledAt: DateTime.Utc = DateTime.makeUnsafe("2026-12-06T08:00:00.000Z");
  const parentId = ThreadId.make("parent-1");
  const baton1Id = ThreadId.make("baton-1");
  const baton2Id = ThreadId.make("baton-2");
  const lineage = {
    parentThreadId: parentId,
    rootThreadId: parentId,
    parentNodeId: null,
    relationshipToParent: "subagent" as const,
  };

  const pendingBaton = {
    id: baton1Id,
    tags: [
      formatRelayRootThreadTag(baton1Id),
      formatRelayIndexThreadTag(0),
      THREAD_TAG_RELAY_NEEDED,
    ],
    archivedAt: null,
    deletedAt: null,
    settledAt,
    lineage,
  };
  assert.isTrue(isProtectedByRelayChain([pendingBaton], [pendingBaton]));

  const settledBaton1 = {
    ...pendingBaton,
    tags: [formatRelayRootThreadTag(baton1Id), formatRelayIndexThreadTag(0)],
  };
  const activeBaton2 = {
    id: baton2Id,
    tags: [formatRelayRootThreadTag(baton1Id), formatRelayIndexThreadTag(1)],
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    lineage,
  };
  assert.isTrue(isProtectedByRelayChain([settledBaton1], [settledBaton1, activeBaton2]));

  const settledParent = {
    id: parentId,
    tags: [],
    archivedAt: null,
    deletedAt: null,
    settledAt,
  };
  const settledBaton2 = { ...activeBaton2, settledAt };
  assert.isFalse(
    isProtectedByRelayChain(
      [settledBaton1, settledBaton2],
      [settledParent, settledBaton1, settledBaton2],
    ),
  );
});

it.effect("applies migration 0106 columns to scheduled_tasks", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const cols = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
    const names = new Set(cols.map((col) => col.name));
    assert.isTrue(names.has("preset_id"));
    assert.isTrue(names.has("local_event_kind"));
    assert.isTrue(names.has("silent_on_pass"));
    assert.isTrue(names.has("idle_delay_seconds"));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
