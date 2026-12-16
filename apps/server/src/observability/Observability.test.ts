import * as SqliteClient from "@coop-code/shared/nodeSqliteClient";
import type { EffectTraceRecord } from "@coop-code/shared/observability";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as ServerConfig from "../config.ts";
import * as ResourceAttribution from "../resourceTelemetry/ResourceAttribution.ts";
import * as Observability from "./Observability.ts";

describe("server trace", () => {
  it.effect.each([false, true])(
    "records business and error spans with SQL tracing enabled = %s",
    (enabled) =>
      Effect.gen(function* () {
        const { serverTracePath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const propagation = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`SELECT 1`.pipe(Effect.withSpan("business.operation"));
          yield* Effect.fail("expected").pipe(Effect.withSpan("business.error"), Effect.flip);
          yield* sql`SELECT * FROM missing_table`.pipe(Effect.flip);
          return yield* Statement.SpanPropagationEnabled;
        }).pipe(
          Effect.provide(
            Layer.merge(SqliteClient.layer({ filename: ":memory:" }), Observability.layer),
          ),
        );
        const text = yield* fs.readFileString(serverTracePath);
        const records = text
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as EffectTraceRecord);
        const statements = records.filter((record) => "effect.sql.method" in record.attributes);
        assert.equal(
          records.find((record) => record.name === "business.operation")?.exit._tag,
          "Success",
        );
        assert.equal(
          records.find((record) => record.name === "business.error")?.exit._tag,
          "Failure",
        );
        assert.isTrue(statements.some((record) => record.exit._tag === "Failure"));
        assert.equal(
          statements.some((record) => record.exit._tag === "Success"),
          enabled,
        );
        assert.equal(propagation, enabled);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: enabled ? { COOP_CODE_TRACE_SQL: "1" } : {},
              }),
            ),
            ResourceAttribution.layer,
            ServerConfig.layerTest(".", { prefix: "coop-trace-" }),
          ).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
  );
});
