import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE orchestration_v2_worktree_cleanup (
    thread_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, payload_json TEXT NOT NULL
  ) WITHOUT ROWID`;
  yield* sql`CREATE TABLE orchestration_v2_checkpoint_cleanup (
    thread_id TEXT PRIMARY KEY, workspace_root TEXT, worktree_path TEXT, scopes_json TEXT NOT NULL
  ) WITHOUT ROWID`;
});
