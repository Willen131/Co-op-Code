// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as OutputDietService from "../mcp/OutputDietService.ts";
import {
  clearSubagentGateState,
  findOutOfScopeFiles,
  SubagentReceiptGate,
  layer as SubagentReceiptGateLayer,
} from "./SubagentReceiptGate.ts";
import { captureWorkspaceBaselineSnapshot } from "./WorktreeDirtySync.ts";

function git(cwd: string, args: ReadonlyArray<string>): void {
  const res = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
}

describe("SubagentReceiptGate", () => {
  it("matches allowedPaths globs and flags out-of-scope files", () => {
    const out = findOutOfScopeFiles(
      ["apps/server/src/a.ts", "apps/web/src/b.tsx", "packages/contracts/src/c.ts"],
      ["apps/server/src/**", "packages/contracts/src/*.ts"],
    );
    assert.deepEqual(out, ["apps/web/src/b.tsx"]);
  });

  it.live(
    "steers once on scope violation, then finalizes with [SCOPE_VIOLATION] and OutputDiet savings",
    () =>
      Effect.gen(function* () {
        const repoDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-receipt-scope-"));
        const childId = ThreadId.make("thread:receipt-scope");
        try {
          git(repoDir, ["init", "-q"]);
          git(repoDir, ["config", "user.email", "test@coop.local"]);
          git(repoDir, ["config", "user.name", "Coop Test"]);
          NodeFS.mkdirSync(NodePath.join(repoDir, "src"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "src", "allowed.ts"),
            "export const a = 1;\n",
          );
          NodeFS.writeFileSync(NodePath.join(repoDir, "src", "other.ts"), "export const b = 1;\n");
          git(repoDir, ["add", "."]);
          git(repoDir, ["commit", "-q", "-m", "init"]);

          const baseline = captureWorkspaceBaselineSnapshot(repoDir);
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "src", "allowed.ts"),
            "export function updatedFn(): number { return 2; }\n",
          );
          NodeFS.writeFileSync(NodePath.join(repoDir, "src", "other.ts"), "export const b = 99;\n");

          const testLayer = SubagentReceiptGateLayer.pipe(
            Layer.provideMerge(OutputDietService.layer),
          );
          yield* Effect.gen(function* () {
            const diet = yield* OutputDietService.OutputDietService;
            const gate = yield* SubagentReceiptGate;
            yield* diet.storeAndFold({
              threadId: childId,
              text: Array.from({ length: 120 }, (_, i) => `log line ${i}: ${"x".repeat(30)}`).join(
                "\n",
              ),
              thresholdChars: 500,
            });

            const first = yield* gate.evaluate({
              childThreadId: childId,
              workspaceRoot: repoDir,
              baseline,
              config: { allowedPaths: ["src/allowed.ts"] },
            });
            assert.equal(first.action, "steer");
            if (first.action === "steer") {
              assert.equal(first.reason, "scope_violation");
              assert.include(first.steerMessage, "src/other.ts");
            }

            const second = yield* gate.evaluate({
              childThreadId: childId,
              workspaceRoot: repoDir,
              baseline,
              config: { allowedPaths: ["src/allowed.ts"] },
            });
            assert.equal(second.action, "finalize");
            if (second.action === "finalize") {
              assert.equal(second.receipt.scopeStatus, "violation");
              assert.deepEqual(second.receipt.outOfScopeFiles, ["src/other.ts"]);
              assert.equal(second.receipt.changedFileCount, 2);
              assert.isAbove(second.receipt.foldedEstimatedTokensSaved, 0);
              assert.include(second.receipt.receiptText, "[Verified Receipt]");
              assert.include(second.receipt.receiptText, "[SCOPE_VIOLATION]");
              assert.include(second.receipt.receiptText, "updatedFn");
            }
          }).pipe(Effect.provide(testLayer));
        } finally {
          clearSubagentGateState(childId);
          NodeFS.rmSync(repoDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
      }),
  );

  it.live("steers once on verifyCommand failure and finalizes pass once fixed", () =>
    Effect.gen(function* () {
      const repoDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-receipt-verify-"));
      const childId = ThreadId.make("thread:receipt-verify");
      try {
        git(repoDir, ["init", "-q"]);
        const baseline = captureWorkspaceBaselineSnapshot(repoDir);
        const testLayer = SubagentReceiptGateLayer.pipe(
          Layer.provideMerge(OutputDietService.layer),
        );
        yield* Effect.gen(function* () {
          const gate = yield* SubagentReceiptGate;
          const failRun = yield* gate.evaluate({
            childThreadId: childId,
            workspaceRoot: repoDir,
            baseline,
            config: { verifyCommand: `node -e "process.exit(1)"` },
          });
          assert.equal(failRun.action, "steer");
          if (failRun.action === "steer") assert.equal(failRun.reason, "verify_failed");

          const passRun = yield* gate.evaluate({
            childThreadId: childId,
            workspaceRoot: repoDir,
            baseline,
            config: { verifyCommand: `node -e "process.exit(0)"` },
          });
          assert.equal(passRun.action, "finalize");
          if (passRun.action === "finalize") {
            assert.equal(passRun.receipt.verifyStatus, "passed");
            assert.equal(passRun.receipt.verifyExitCode, 0);
            assert.include(passRun.receipt.receiptText, "verify=pass(0)");
          }
        }).pipe(Effect.provide(testLayer));
      } finally {
        clearSubagentGateState(childId);
        NodeFS.rmSync(repoDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    }),
  );
});
