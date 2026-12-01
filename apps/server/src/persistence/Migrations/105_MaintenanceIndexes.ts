import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE INDEX idx_legacy_thread_receipts ON orchestration_command_receipts(command_type)
    WHERE command_type = 'legacy' AND aggregate_kind = 'thread'`;
  yield* sql`CREATE INDEX idx_auth_sessions_inactive ON auth_sessions(
    min(expires_at, coalesce(revoked_at, expires_at)))`;
  yield* sql`CREATE INDEX idx_auth_pairing_links_inactive ON auth_pairing_links(
    min(expires_at, coalesce(consumed_at, expires_at),
      coalesce(CASE WHEN connect_denied = 0 THEN revoked_at END, expires_at)))`;
});
