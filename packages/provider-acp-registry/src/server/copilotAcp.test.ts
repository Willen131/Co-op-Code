import type { AcpAdapterV2ExtensionContext } from "@coop-code/provider-acp/server/adapter";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { makeCopilotSubagentRouting } from "./copilotAcp.ts";

it.effect("reports only applied root compactions, including legacy successes", () =>
  Effect.gen(function* () {
    const reports: Array<Parameters<AcpAdapterV2ExtensionContext["reportExternalCompaction"]>[0]> =
      [];
    const handleExtNotification: AcpAdapterV2ExtensionContext["runtime"]["handleExtNotification"] =
      (_method, schema, handle) => {
        const notify = (data: Record<string, unknown>, agentId?: string) =>
          handle(
            Schema.decodeUnknownSync(schema)({
              sessionId: "root",
              type: "session.compaction_complete",
              ...(agentId === undefined ? {} : { agentId }),
              data,
            }),
          ).pipe(Effect.orDie);
        const applied = {
          success: true,
          outcome: "applied",
          trigger: "manual",
          requestId: "req",
          preCompactionTokens: 140_000,
        };
        return Effect.gen(function* () {
          yield* notify(applied, "child");
          yield* notify({ ...applied, success: false });
          yield* notify({ ...applied, outcome: "discarded" });
          yield* notify(applied);
          yield* notify({ success: true, trigger: "threshold", preCompactionTokens: -1 });
        });
      };
    yield* makeCopilotSubagentRouting().registerExtensions({
      runtime: { handleExtNotification },
      reportExternalCompaction: (input) =>
        Effect.sync(() => {
          reports.push(input);
        }),
      finishSubagent: () => Effect.die("unexpected subagent event"),
      reportForegroundWork: () => Effect.die("unexpected foreground event"),
    });
    assert.deepEqual(reports, [
      { sessionId: "root", trigger: "manual", compactionKey: "req", beforeTokenCount: 140_000 },
      { sessionId: "root", trigger: "auto" },
    ]);
  }),
);
