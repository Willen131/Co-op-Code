// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { SubagentVerifiedReceipt, ThreadId } from "@coop-code/contracts";
import { isWithinRoot } from "@coop-code/shared/skillFiles";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { foldToolOutput } from "../mcp/OutputDietFolder.ts";
import * as OutputDietService from "../mcp/OutputDietService.ts";
import { runWorkspaceCommand } from "../mcp/toolkits/tokenDiet/execProcess.ts";
import { extractExportedSignatures } from "./BriefingPackService.ts";
import {
  captureWorkspaceBaselineSnapshot,
  computeNetWorkspaceChanges,
  getWorkspaceBaseline,
  type WorkspaceBaselineSnapshot,
} from "./WorktreeDirtySync.ts";

const MAX_GATE_ENTRIES = 512;

export interface SubagentGateConfig {
  readonly allowedPaths?: ReadonlyArray<string> | undefined;
  readonly verifyCommand?: string | undefined;
  readonly workspaceRoot?: string | undefined;
}

export type SubagentReceiptGateOutcome =
  | {
      readonly action: "steer";
      readonly reason: "scope_violation" | "verify_failed";
      readonly steerMessage: string;
    }
  | {
      readonly action: "finalize";
      readonly receipt: SubagentVerifiedReceipt;
    };

export interface EvaluateSubagentGateInput {
  readonly childThreadId: ThreadId;
  readonly workspaceRoot?: string | undefined;
  readonly baseline?: WorkspaceBaselineSnapshot | undefined;
  readonly config?: SubagentGateConfig | undefined;
}

export interface SubagentReceiptGateShape {
  readonly evaluate: (
    input: EvaluateSubagentGateInput,
  ) => Effect.Effect<SubagentReceiptGateOutcome>;
  readonly getReceipt: (
    childThreadId: ThreadId,
  ) => Effect.Effect<SubagentVerifiedReceipt | undefined>;
}

export class SubagentReceiptGate extends Context.Service<
  SubagentReceiptGate,
  SubagentReceiptGateShape
>()("@coop-code/server/orchestration-v2/SubagentReceiptGate") {}

function globPatternToRegex(pattern: string): RegExp {
  const norm = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (norm.endsWith("/")) {
    const escaped = norm.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^${escaped}.*$`, "i");
  }
  let regexStr = "^";
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i]!;
    if (ch === "*" && norm[i + 1] === "*") {
      regexStr += ".*";
      i += norm[i + 2] === "/" ? 2 : 1;
    } else if (ch === "*") {
      regexStr += "[^/]*";
    } else if (ch === "?") {
      regexStr += "[^/]";
    } else {
      regexStr += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  regexStr += "(?:/.*)?$";
  return new RegExp(regexStr, "i");
}

export function findOutOfScopeFiles(
  changedFiles: ReadonlyArray<string>,
  allowedPaths: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  if (!allowedPaths || allowedPaths.length === 0) return [];
  const matchers = allowedPaths
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map(globPatternToRegex);
  if (matchers.length === 0) return [];
  return changedFiles.filter((file) => {
    const norm = file.replace(/\\/g, "/").replace(/^\.\//, "");
    return !matchers.some((re) => re.test(norm));
  });
}

const summarizeExportedSymbols = Effect.fn("SubagentReceiptGate.summarizeExportedSymbols")(
  function* (workspaceRoot: string, changedFiles: ReadonlyArray<string>) {
    const names: Array<string> = [];
    const realRoot = yield* Effect.tryPromise({
      try: async () => NodePath.toNamespacedPath(await NodeFSP.realpath(workspaceRoot)),
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => undefined));
    if (!realRoot) return undefined;
    for (const rel of changedFiles.slice(0, 4)) {
      if (!/\.(?:ts|tsx|js|mjs)$/.test(rel)) continue;
      const source = yield* Effect.tryPromise({
        try: async () => {
          const abs = NodePath.resolve(workspaceRoot, rel);
          const lstat = await NodeFSP.lstat(abs);
          if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > 256 * 1024)
            return undefined;
          const realAbs = NodePath.toNamespacedPath(await NodeFSP.realpath(abs));
          if (!isWithinRoot(NodePath, realAbs, realRoot)) return undefined;
          return NodeFSP.readFile(abs, "utf8");
        },
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (!source) continue;
      for (const sig of extractExportedSignatures(source).slice(0, 2)) {
        const m =
          /^export\s+(?:async\s+)?(?:function|class|interface|type|const|enum)\s+(\w+)/.exec(sig);
        if (m?.[1] && names.length < 4) names.push(m[1]);
      }
    }
    return names.length > 0 ? names.join(", ") : undefined;
  },
);

function formatVerifiedReceiptText(receipt: Omit<SubagentVerifiedReceipt, "receiptText">): string {
  const parts: Array<string> = [
    `files=${receipt.changedFileCount} (+${receipt.insertions}/-${receipt.deletions})`,
  ];
  if (receipt.scopeStatus === "violation") {
    const listed = receipt.outOfScopeFiles.slice(0, 3).join(", ");
    const more =
      receipt.outOfScopeFiles.length > 3 ? ` +${receipt.outOfScopeFiles.length - 3}` : "";
    parts.push(`[SCOPE_VIOLATION] out-of-scope: ${listed}${more}`);
  } else if (receipt.scopeStatus === "clean") {
    parts.push("scope=clean");
  }
  if (receipt.verifyStatus === "passed") {
    parts.push("verify=pass(0)");
  } else if (receipt.verifyStatus === "failed") {
    parts.push(`verify=FAIL(exit=${receipt.verifyExitCode ?? 1})`);
  }
  if (receipt.foldedEstimatedTokensSaved > 0) {
    parts.push(`diet=~${receipt.foldedEstimatedTokensSaved}tok saved`);
  }
  if (receipt.exportedSymbolSummary) {
    parts.push(`exports=${receipt.exportedSymbolSummary}`);
  }
  const line = `[Verified Receipt] ${parts.join(" | ")}`;
  return line.length <= 220 ? line : `${line.slice(0, 217).trimEnd()}...`;
}

const gateConfigs = new Map<ThreadId, SubagentGateConfig>();
const verifiedReceipts = new Map<ThreadId, SubagentVerifiedReceipt>();
const retryCounts = new Map<ThreadId, { scope: number; verify: number }>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_GATE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export const registerSubagentGateConfig = (
  threadId: ThreadId,
  config: SubagentGateConfig,
): void => {
  setBounded(gateConfigs, threadId, config);
  retryCounts.delete(threadId);
  verifiedReceipts.delete(threadId);
};

export const getSubagentVerifiedReceipt = (
  threadId: ThreadId,
): SubagentVerifiedReceipt | undefined => verifiedReceipts.get(threadId);

export const clearSubagentGateState = (threadId: ThreadId): void => {
  gateConfigs.delete(threadId);
  verifiedReceipts.delete(threadId);
  retryCounts.delete(threadId);
};

const make = Effect.gen(function* () {
  const dietOpt = yield* Effect.serviceOption(OutputDietService.OutputDietService);

  const evaluate: SubagentReceiptGateShape["evaluate"] = Effect.fn("SubagentReceiptGate.evaluate")(
    function* (input) {
      const config = input.config ?? gateConfigs.get(input.childThreadId) ?? {};
      const workspaceRoot = input.workspaceRoot ?? config.workspaceRoot;
      const baseline =
        input.baseline ??
        getWorkspaceBaseline(input.childThreadId) ??
        (workspaceRoot ? yield* captureWorkspaceBaselineSnapshot(workspaceRoot) : undefined);

      const net =
        baseline && workspaceRoot
          ? yield* computeNetWorkspaceChanges(baseline, workspaceRoot)
          : { added: [], modified: [], deleted: [], allChanged: [], insertions: 0, deletions: 0 };

      const retries = retryCounts.get(input.childThreadId) ?? { scope: 0, verify: 0 };
      const outOfScopeFiles = findOutOfScopeFiles(net.allChanged, config.allowedPaths);
      if (outOfScopeFiles.length > 0 && retries.scope < 1) {
        setBounded(retryCounts, input.childThreadId, { ...retries, scope: retries.scope + 1 });
        return {
          action: "steer" as const,
          reason: "scope_violation" as const,
          steerMessage: `[SCOPE_VIOLATION] Modified files outside allowedPaths: ${outOfScopeFiles.join(", ")}. Revert those out-of-scope edits and keep changes strictly within: ${(config.allowedPaths ?? []).join(", ")}.`,
        };
      }

      let verifyStatus: SubagentVerifiedReceipt["verifyStatus"] = "skipped";
      let verifyExitCode: number | undefined;
      let verifyDurationMs: number | undefined;
      if (config.verifyCommand && workspaceRoot) {
        const cmdResult = yield* runWorkspaceCommand({
          command: config.verifyCommand,
          cwd: workspaceRoot,
        }).pipe(
          Effect.orElseSucceed(() => ({
            exitCode: 1,
            timedOut: false,
            durationMs: 0,
            rawOutput: "verify error",
          })),
        );
        verifyExitCode = cmdResult.exitCode;
        verifyDurationMs = cmdResult.durationMs;
        const folded = Option.isSome(dietOpt)
          ? yield* dietOpt.value.storeAndFold({
              threadId: input.childThreadId,
              text: cmdResult.rawOutput,
              command: config.verifyCommand,
              exitCode: cmdResult.exitCode,
              workspaceRoot,
            })
          : foldToolOutput({
              text: cmdResult.rawOutput,
              command: config.verifyCommand,
              exitCode: cmdResult.exitCode,
              workspaceRoot,
            });
        if (cmdResult.exitCode !== 0 && retries.verify < 1) {
          setBounded(retryCounts, input.childThreadId, { ...retries, verify: retries.verify + 1 });
          return {
            action: "steer" as const,
            reason: "verify_failed" as const,
            steerMessage: `[VERIFY_FAILED] Command "${config.verifyCommand}" exited with code ${cmdResult.exitCode}. Fix the errors below and finish cleanly:\n${folded.text.slice(0, 1_500)}`,
          };
        }
        verifyStatus = cmdResult.exitCode === 0 ? "passed" : "failed";
      }

      const savings = Option.isSome(dietOpt)
        ? yield* dietOpt.value.getThreadSavings(input.childThreadId)
        : { savedChars: 0, estimatedTokensSaved: 0 };
      const scopeStatus: SubagentVerifiedReceipt["scopeStatus"] =
        !config.allowedPaths || config.allowedPaths.length === 0
          ? "unchecked"
          : outOfScopeFiles.length > 0
            ? "violation"
            : "clean";
      const exportedSymbolSummary = workspaceRoot
        ? yield* summarizeExportedSymbols(workspaceRoot, net.allChanged)
        : undefined;
      const baseReceipt = {
        changedFileCount: net.allChanged.length,
        insertions: net.insertions,
        deletions: net.deletions,
        scopeStatus,
        outOfScopeFiles: [...outOfScopeFiles],
        verifyStatus,
        ...(verifyExitCode === undefined ? {} : { verifyExitCode }),
        ...(verifyDurationMs === undefined ? {} : { verifyDurationMs }),
        foldedSavedChars: savings.savedChars,
        foldedEstimatedTokensSaved: savings.estimatedTokensSaved,
        ...(exportedSymbolSummary === undefined ? {} : { exportedSymbolSummary }),
      };
      const receipt: SubagentVerifiedReceipt = {
        ...baseReceipt,
        receiptText: formatVerifiedReceiptText(baseReceipt),
      };
      setBounded(verifiedReceipts, input.childThreadId, receipt);
      return { action: "finalize" as const, receipt };
    },
  );

  const getReceipt: SubagentReceiptGateShape["getReceipt"] = Effect.fn(
    "SubagentReceiptGate.getReceipt",
  )((childThreadId) => Effect.sync(() => verifiedReceipts.get(childThreadId)));

  return SubagentReceiptGate.of({
    evaluate,
    getReceipt,
  });
});

export const layer = Layer.effect(SubagentReceiptGate, make);
