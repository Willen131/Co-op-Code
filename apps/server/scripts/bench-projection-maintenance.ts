import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../src/persistence/Sqlite.ts";
import * as Maintenance from "../src/orchestration-v2/ProjectionMaintenance.ts";

const measurement = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "coop-maintenance-bench-" });
      const database = Sqlite.layerFromPath(path.join(directory, "bench.sqlite"));
      return yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* Maintenance.ProjectionMaintenanceV2;
        yield* sql`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < 40000)
      INSERT INTO orchestration_command_receipts
      (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status)
      SELECT 'id-' || n, 'thread', 'bench', 'thread.visit', '2020-01-01T00:00:00.000Z', n, 'accepted' FROM seq`;
        const times: number[] = [];
        let pages = 0;
        for (let i = 0; i < 11; i++) {
          pages = 0;
          const start = performance.now();
          yield* service.pruneEventStore(
            Effect.sync(() => {
              pages++;
            }),
          );
          if (i > 0) times.push(performance.now() - start);
        }
        times.sort((a, b) => a - b);
        return {
          receipts: 40000,
          samples: times.length,
          medianMs: (times[4]! + times[5]!) / 2,
          maxMs: times.at(-1),
          pages,
          rssMiB: process.memoryUsage().rss / 1048576,
        };
      }).pipe(Effect.provide(Maintenance.layer.pipe(Layer.provideMerge(database))));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
await Effect.runPromise(Console.log(JSON.stringify(measurement)));
