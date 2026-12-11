// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import {
  type OrchestrationV2DomainEvent,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@coop-code/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import {
  DEFAULT_OUTPUT_DIET_THRESHOLD_CHARS,
  estimateTokens,
  foldToolOutput,
} from "./OutputDietFolder.ts";

const DEFAULT_MAX_THREAD_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_THREADS = 256;
const DEFAULT_EXPAND_MAX_CHARS = 8_000;
const MAX_LINEAGE_HOPS = 32;

export interface OutputDietSavings {
  readonly foldedCount: number;
  readonly originalChars: number;
  readonly foldedChars: number;
  readonly savedChars: number;
  readonly estimatedTokensSaved: number;
}

export interface StoreAndFoldInput {
  readonly threadId: ThreadId;
  readonly childRunId?: string | undefined;
  readonly text: string;
  readonly toolName?: string | undefined;
  readonly command?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly thresholdChars?: number | undefined;
}

export interface StoreAndFoldResult {
  readonly text: string;
  readonly folded: boolean;
  readonly refId?: string | undefined;
  readonly originalChars: number;
  readonly foldedChars: number;
  readonly savedChars: number;
  readonly estimatedTokensSaved: number;
}

export interface ExpandRefInput {
  readonly refId: string;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
  readonly grep?: string | undefined;
  readonly maxChars?: number | undefined;
}

export interface ExpandRefResult {
  readonly refId: string;
  readonly totalLines: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly matchedLines?: number | undefined;
  readonly truncated: boolean;
  readonly text: string;
}

export interface OutputDietServiceShape {
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly storeAndFold: (input: StoreAndFoldInput) => Effect.Effect<StoreAndFoldResult>;
  readonly expandRef: (
    scope: McpInvocationContext.McpInvocationScope,
    input: ExpandRefInput,
  ) => Effect.Effect<ExpandRefResult, OrchestratorMcpFailure>;
  readonly getThreadSavings: (threadId: ThreadId) => Effect.Effect<OutputDietSavings>;
  readonly gcThread: (threadId: ThreadId) => Effect.Effect<void>;
}

export class OutputDietService extends Context.Service<OutputDietService, OutputDietServiceShape>()(
  "@coop-code/server/mcp/OutputDietService",
) {}

interface StoredSnapshot {
  readonly refId: string;
  readonly threadId: ThreadId;
  readonly childRunId?: string | undefined;
  readonly rawText: string;
  readonly bytes: number;
}

interface ThreadBucket {
  readonly snapshots: Map<string, StoredSnapshot>;
  totalBytes: number;
  foldedCount: number;
  originalChars: number;
  foldedChars: number;
  savedChars: number;
}

const ZERO_SAVINGS: OutputDietSavings = {
  foldedCount: 0,
  originalChars: 0,
  foldedChars: 0,
  savedChars: 0,
  estimatedTokensSaved: 0,
};

export interface OutputDietOptions {
  readonly maxThreadBytes?: number | undefined;
  readonly maxThreads?: number | undefined;
  readonly defaultThresholdChars?: number | undefined;
}

function normalizeRefId(raw: string): string {
  return raw.trim().replace(/^#/, "");
}

function buildLineMatcher(grep: string): (line: string) => boolean {
  try {
    const regex = new RegExp(grep, "i");
    return (line) => regex.test(line);
  } catch {
    const needle = grep.toLowerCase();
    return (line) => line.toLowerCase().includes(needle);
  }
}

const make = Effect.fn("OutputDietService.make")(function* (options: OutputDietOptions = {}) {
  const orchestratorOpt = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
  const projectionsOpt = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const maxThreadBytes = options.maxThreadBytes ?? DEFAULT_MAX_THREAD_BYTES;
  const maxThreads = options.maxThreads ?? DEFAULT_MAX_THREADS;
  const defaultThreshold = options.defaultThresholdChars ?? DEFAULT_OUTPUT_DIET_THRESHOLD_CHARS;

  const buckets = new Map<ThreadId, ThreadBucket>();
  const refIndex = new Map<string, ThreadId>();

  const evictThread = (threadId: ThreadId) => {
    const bucket = buckets.get(threadId);
    if (!bucket) return;
    for (const refId of bucket.snapshots.keys()) refIndex.delete(refId);
    buckets.delete(threadId);
  };

  const touchBucket = (threadId: ThreadId): ThreadBucket => {
    let bucket = buckets.get(threadId);
    if (bucket) {
      buckets.delete(threadId);
      buckets.set(threadId, bucket);
      return bucket;
    }
    while (buckets.size >= maxThreads) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      evictThread(oldest);
    }
    bucket = {
      snapshots: new Map(),
      totalBytes: 0,
      foldedCount: 0,
      originalChars: 0,
      foldedChars: 0,
      savedChars: 0,
    };
    buckets.set(threadId, bucket);
    return bucket;
  };

  const canReadOwnerThread = Effect.fn("OutputDietService.canReadOwnerThread")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    ownerThreadId: ThreadId,
  ) {
    const callerThreadId = scope.thread?.threadId;
    if (callerThreadId === undefined) return scope.client !== undefined;
    if (callerThreadId === ownerThreadId) return true;
    if (Option.isNone(projectionsOpt)) return false;
    const projections = projectionsOpt.value;
    const seen = new Set<ThreadId>([ownerThreadId]);
    let cursor: ThreadId | null = ownerThreadId;
    for (let hop = 0; hop < MAX_LINEAGE_HOPS && cursor !== null; hop++) {
      const currentId: ThreadId = cursor;
      const shell = (yield* projections
        .getThreadShell(currentId)
        .pipe(Effect.orElseSucceed(() => null))) as {
        readonly lineage?: { readonly parentThreadId?: ThreadId | null };
      } | null;
      const parentId: ThreadId | null = shell?.lineage?.parentThreadId ?? null;
      if (parentId === callerThreadId) return true;
      if (parentId === null || seen.has(parentId)) break;
      seen.add(parentId);
      cursor = parentId;
    }
    return false;
  });

  const storeAndFold: OutputDietServiceShape["storeAndFold"] = Effect.fn(
    "OutputDietService.storeAndFold",
  )((input) =>
    Effect.sync(() => {
      const threshold = input.thresholdChars ?? defaultThreshold;
      const probe = foldToolOutput({ ...input, thresholdChars: threshold });
      if (!probe.folded) {
        return {
          text: probe.text,
          folded: false,
          originalChars: probe.originalChars,
          foldedChars: probe.foldedChars,
          savedChars: 0,
          estimatedTokensSaved: 0,
        };
      }
      const refId = `ref_${NodeCrypto.randomBytes(4).toString("hex")}`;
      const finalResult = foldToolOutput({ ...input, thresholdChars: threshold, refId });
      const bytes = Buffer.byteLength(input.text, "utf8");
      const bucket = touchBucket(input.threadId);
      if (bytes <= maxThreadBytes) {
        while (bucket.totalBytes + bytes > maxThreadBytes && bucket.snapshots.size > 0) {
          const oldestKey = bucket.snapshots.keys().next().value;
          if (oldestKey === undefined) break;
          const oldest = bucket.snapshots.get(oldestKey);
          bucket.snapshots.delete(oldestKey);
          refIndex.delete(oldestKey);
          if (oldest) bucket.totalBytes = Math.max(0, bucket.totalBytes - oldest.bytes);
        }
        bucket.snapshots.set(refId, {
          refId,
          threadId: input.threadId,
          childRunId: input.childRunId,
          rawText: input.text,
          bytes,
        });
        bucket.totalBytes += bytes;
        refIndex.set(refId, input.threadId);
      }
      bucket.foldedCount += 1;
      bucket.originalChars += finalResult.originalChars;
      bucket.foldedChars += finalResult.foldedChars;
      bucket.savedChars += finalResult.savedChars;
      return {
        text: finalResult.text,
        folded: true,
        refId,
        originalChars: finalResult.originalChars,
        foldedChars: finalResult.foldedChars,
        savedChars: finalResult.savedChars,
        estimatedTokensSaved: finalResult.estimatedTokensSaved,
      };
    }),
  );

  const expandRef: OutputDietServiceShape["expandRef"] = Effect.fn("OutputDietService.expandRef")(
    function* (scope, input) {
      const refId = normalizeRefId(input.refId);
      const ownerThreadId = refIndex.get(refId);
      const snapshot =
        ownerThreadId === undefined ? undefined : buckets.get(ownerThreadId)?.snapshots.get(refId);
      if (ownerThreadId === undefined || snapshot === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Reference #${refId} was not found or has already been evicted.`,
        });
      }
      const allowed = yield* canReadOwnerThread(scope, ownerThreadId);
      if (!allowed) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Reference #${refId} belongs to another thread outside this caller's delegation scope.`,
        });
      }
      const allLines = snapshot.rawText.split(/\r?\n/);
      const totalLines = allLines.length;
      const start = Math.max(1, Math.min(totalLines, Math.floor(input.startLine ?? 1)));
      const end = Math.max(start, Math.min(totalLines, Math.floor(input.endLine ?? totalLines)));
      const maxChars = Math.max(
        256,
        Math.min(32_000, Math.floor(input.maxChars ?? DEFAULT_EXPAND_MAX_CHARS)),
      );

      const selected: Array<string> = [];
      let matchedLines: number | undefined;
      if (input.grep && input.grep.trim().length > 0) {
        const matcher = buildLineMatcher(input.grep.trim());
        matchedLines = 0;
        for (let i = start - 1; i < end; i++) {
          const line = allLines[i]!;
          if (matcher(line)) {
            matchedLines += 1;
            selected.push(`${i + 1}: ${line}`);
          }
        }
      } else {
        for (let i = start - 1; i < end; i++) {
          selected.push(`${i + 1}: ${allLines[i]!}`);
        }
      }

      const joined = selected.join("\n");
      const truncated = joined.length > maxChars;
      const text = truncated ? `${joined.slice(0, maxChars)}\n... [truncated]` : joined;
      return {
        refId,
        totalLines,
        startLine: start,
        endLine: end,
        ...(matchedLines === undefined ? {} : { matchedLines }),
        truncated,
        text,
      };
    },
  );

  const getThreadSavings: OutputDietServiceShape["getThreadSavings"] = Effect.fn(
    "OutputDietService.getThreadSavings",
  )((threadId) =>
    Effect.sync(() => {
      const bucket = buckets.get(threadId);
      if (!bucket) return ZERO_SAVINGS;
      return {
        foldedCount: bucket.foldedCount,
        originalChars: bucket.originalChars,
        foldedChars: bucket.foldedChars,
        savedChars: bucket.savedChars,
        estimatedTokensSaved: estimateTokens(bucket.savedChars),
      };
    }),
  );

  const gcThread: OutputDietServiceShape["gcThread"] = Effect.fn("OutputDietService.gcThread")(
    (threadId) => Effect.sync(() => evictThread(threadId)),
  );

  const handleLifecycleEvent = (event: OrchestrationV2DomainEvent) =>
    event.type === "thread.deleted" || event.type === "thread.archived"
      ? gcThread(event.threadId)
      : Effect.void;

  const start: OutputDietServiceShape["start"] = Effect.fn("OutputDietService.start")(function* () {
    if (Option.isNone(orchestratorOpt)) return;
    yield* forkParked(
      Stream.runForEach(orchestratorOpt.value.streamDomainEvents, handleLifecycleEvent).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("mcp.output-diet.gc-stream-failed", { cause }),
        ),
      ),
    );
  });

  return OutputDietService.of({
    start,
    storeAndFold,
    expandRef,
    getThreadSavings,
    gcThread,
  });
});

export const layer = Layer.effect(OutputDietService, make());
