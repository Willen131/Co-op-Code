import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE orchestration_v2_deleted_thread_ids (
    thread_id TEXT PRIMARY KEY NOT NULL
  ) WITHOUT ROWID`;
  yield* sql`INSERT OR IGNORE INTO orchestration_v2_deleted_thread_ids(thread_id)
    SELECT aggregate_id FROM orchestration_command_receipts AS receipt
    WHERE aggregate_kind = 'thread' AND command_type = 'thread.delete' AND status = 'accepted'
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = receipt.aggregate_id
      )`;
});
