import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN preset_id TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN local_event_kind TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN silent_on_pass INTEGER NOT NULL DEFAULT 1`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN idle_delay_seconds INTEGER NOT NULL DEFAULT 60`;
  yield* sql`UPDATE scheduled_tasks SET silent_on_pass = 0 WHERE preset_id IS NULL`;
});
