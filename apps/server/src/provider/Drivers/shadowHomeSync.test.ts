import { describe, expect, it } from "@effect/vitest";

import {
  isShadowLocalDatabaseEntry,
  isShadowTransientEntry,
  SHADOW_MANIFEST_FILE,
} from "./shadowHomeSync.ts";

// [name, isShadowTransientEntry, isShadowLocalDatabaseEntry]
const cases: ReadonlyArray<readonly [string, boolean, boolean]> = [
  ["goals_1.sqlite", false, true],
  ["GOALS_1.SQLITE", false, true],
  ["state.sqlite3", false, true],
  ["history.db", false, true],
  ["goals_1.sqlite-shm", true, false],
  ["goals_1.sqlite-wal", true, false],
  ["GOALS.SQLITE-WAL", true, false],
  ["goals_1.sqlite-journal", true, false],
  ["state.sqlite3-shm", true, false],
  ["state.sqlite3-wal", true, false],
  ["state.sqlite3-journal", true, false],
  ["history.db-shm", true, false],
  ["history.db-wal", true, false],
  ["History.DB-Journal", true, false],
  ["LOCK", true, false],
  ["lock", true, false],
  [".claude.json.lock", true, false],
  [".DS_Store", true, false],
  ["Thumbs.db", true, false],
  ["thumbs.db", true, false],
  ["goals_1.sqlite.lock", true, false],
  ["codex.pid", true, false],
  ["agent.sock", true, false],
  ["a.tmp", true, false],
  ["A.TMP", true, false],
  ["config.toml.tmp.1234", true, false],
  [".tmp", false, false],
  ["tmp", false, false],
  ["Cargo.lock", false, false],
  ["uv.lock", false, false],
  ["package-lock.json", false, false],
  ["auth.lock", false, false],
  ["auth.json", false, false],
  [".sqlite-maintenance.lock", false, false],
  ["config.toml", false, false],
  ["AGENTS.md", false, false],
  ["sessions", false, false],
];

describe("shadowHomeSync", () => {
  it.each(cases)("classifies %s", (name, transient, localDatabase) => {
    expect(isShadowTransientEntry(name)).toBe(transient);
    expect(isShadowLocalDatabaseEntry(name)).toBe(localDatabase);
  });

  it("names the shadow manifest file", () => {
    expect(SHADOW_MANIFEST_FILE).toBe(".coop-shadow-manifest.json");
  });
});
