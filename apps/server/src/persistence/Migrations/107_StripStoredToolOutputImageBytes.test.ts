import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@coop-code/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));
const updatedAt = "2026-10-06T00:00:00.000Z";
const PNG_BASE64 = Buffer.alloc(3_000, 7).toString("base64");

function toolPayload(id: string) {
  return {
    id,
    threadId: "thread-1",
    runId: null,
    nodeId: "node-1",
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: updatedAt,
    completedAt: updatedAt,
    updatedAt,
    type: "dynamic_tool",
    toolName: "Read",
    input: { file_path: "/tmp/shot.png" },
    output: { type: "image", file: { base64: PNG_BASE64, type: "image/png" } },
  };
}

layer("107_StripStoredToolOutputImageBytes", (it) => {
  it.effect("strips every stored image across rowid pages and event rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 106 });
      // More than one 200-row page, with ids descending so rowid order is the reverse of id order.
      const count = 450;
      for (let index = count; index > 0; index -= 1) {
        const id = `item-${String(index).padStart(4, "0")}`;
        const json = JSON.stringify(toolPayload(id));
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, 'thread-1', ${index}, 'dynamic_tool', 'completed', ${updatedAt}, ${json}
          )
        `;
        if (index <= 5) {
          yield* sql`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type,
              occurred_at, actor_kind, payload_json, metadata_json, application_event_version
            ) VALUES (
              ${`evt-${id}`}, 'thread', 'thread-1', ${index}, 'turn-item.updated',
              ${updatedAt}, 'provider', ${json}, '{}', 2
            )
          `;
        }
      }

      yield* runMigrations({ toMigrationInclusive: 107 });

      const [remainingItems] = yield* sql<{ readonly total: number; readonly withBytes: number }>`
        SELECT COUNT(*) AS total, SUM(instr(payload_json, ${PNG_BASE64}) > 0) AS withBytes
        FROM orchestration_v2_projection_turn_items
      `;
      assert.deepStrictEqual(remainingItems, { total: count, withBytes: 0 });

      const [remainingEvents] = yield* sql<{ readonly total: number; readonly withBytes: number }>`
        SELECT COUNT(*) AS total, SUM(instr(payload_json, ${PNG_BASE64}) > 0) AS withBytes
        FROM orchestration_events
      `;
      assert.deepStrictEqual(remainingEvents, { total: 5, withBytes: 0 });
    }),
  );
});
