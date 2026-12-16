import * as HttpObservability from "@coop-code/shared/httpObservability";
import {
  makeLocalFileTracer,
  makeTraceSink,
  type TraceSink,
} from "@coop-code/shared/observability";
import * as OtelEnvironment from "@coop-code/shared/otelEnvironment";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Tracer from "effect/Tracer";
import * as Statement from "effect/sql/Statement";

import * as ServerConfig from "../config.ts";
import * as ResourceAttribution from "../resourceTelemetry/ResourceAttribution.ts";
import * as ServerLogger from "../serverLogger.ts";
import * as BrowserTraceCollector from "./BrowserTraceCollector.ts";
import * as HeapAttribution from "./HeapAttribution.ts";

// Propagation controls connection wait attribution. Effect still emits statement spans.
function omitSuccessfulStatements(sink: TraceSink): TraceSink {
  return {
    ...sink,
    push(record) {
      if (
        record.type === "effect-span" &&
        record.exit._tag === "Success" &&
        "effect.sql.method" in record.attributes
      ) {
        return;
      }
      sink.push(record);
    },
  };
}

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;

    const attribution = yield* ResourceAttribution.ResourceAttribution;
    const traceSql = yield* Config.Boolean("COOP_CODE_TRACE_SQL").pipe(Config.withDefault(false));

    const layerTraceReferences = Layer.mergeAll(
      Layer.succeed(Tracer.MinimumTraceLevel, config.traceMinLevel),
      Layer.succeed(References.TracerTimingEnabled, config.traceTimingEnabled),
      Layer.succeed(Statement.SpanPropagationEnabled, traceSql),
      HttpObservability.layer,
    );

    const layerTracer = Layer.unwrap(
      Effect.gen(function* () {
        const sink = yield* makeTraceSink({
          filePath: config.serverTracePath,
          maxBytes: config.traceMaxBytes,
          maxFiles: config.traceMaxFiles,
          batchWindowMs: config.traceBatchWindowMs,
          onFlush: (stats) =>
            attribution.record({
              component: "server-trace",
              operation: "append",
              logicalWriteBytes: stats.logicalWriteBytes,
              count: stats.count,
              durationMs: stats.durationMs,
            }),
        });
        const tracer = yield* makeLocalFileTracer({
          filePath: config.serverTracePath,
          maxBytes: config.traceMaxBytes,
          maxFiles: config.traceMaxFiles,
          batchWindowMs: config.traceBatchWindowMs,
          sink: traceSql ? sink : omitSuccessfulStatements(sink),
        });

        const enableHeapAttribution = yield* Config.Boolean("COOP_CODE_HEAP_ATTRIBUTION").pipe(
          Config.withDefault(false),
        );
        const activeTracer = enableHeapAttribution
          ? yield* HeapAttribution.make(tracer).pipe(
              Effect.tap((attribution) => attribution.run),
              Effect.map((attribution) => attribution.tracer),
            )
          : tracer;

        return Layer.mergeAll(
          Layer.succeed(Tracer.Tracer, activeTracer),
          BrowserTraceCollector.layer(sink),
        );
      }),
    );

    const layerOtelWarnings = Layer.effectDiscard(
      Effect.forEach(config.otelEnvironment.warnings, (warning) => Effect.logWarning(warning)),
    );

    return layerOtelWarnings.pipe(
      Layer.provideMerge(Layer.mergeAll(ServerLogger.layer, layerTraceReferences, layerTracer)),
      Layer.provide(
        OtelEnvironment.layerResourceAttributes(config.otelEnvironment.resourceAttributes),
      ),
    );
  }),
);
