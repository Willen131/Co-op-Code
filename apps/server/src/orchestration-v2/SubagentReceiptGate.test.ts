// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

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

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const makeRepo = Effect.fn("SubagentReceiptGateTest.makeRepo")((prefix: string) =>
  Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix))),
    (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true, maxRetries: 3 })),
  ),
);

describe("SubagentReceiptGate", () => {
  it("matches allowedPaths globs and flags out-of-scope files", () => {
    const out = findOutOfScopeFiles(
      ["apps/server/src/a.ts", "apps/web/src/b.tsx", "packages/contracts/src/c.ts"],
      ["apps/server/src/**", "packages/contracts/src/*.ts"],
    );
    assert.deepEqual(out, ["apps/web/src/b.tsx"]);
  });

  it.effect(
    "steers once on scope violation, then finalizes with [SCOPE_VIOLATION] and OutputDiet savings",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeRepo("coop-receipt-scope-");
        const childId = ThreadId.make("thread:receipt-scope");
        try {
          const git = (...args: string[]) =>
            execFile("git", args, { cwd: repoDir, windowsHide: true });
          const allowed = NodePath.join(repoDir, "src", "allowed.ts");
          const other = NodePath.join(repoDir, "src", "other.ts");
          yield* Effect.promise(async () => {
            await git("init", "-q");
            await git("config", "user.email", "test@coop.local");
            await git("config", "user.name", "Coop Test");
            await NodeFSP.mkdir(NodePath.join(repoDir, "src"), { recursive: true });
            await NodeFSP.writeFile(allowed, "export const a = 1;\n");
            await NodeFSP.writeFile(other, "export const b = 1;\n");
            await git("add", ".");
            await git("commit", "-q", "-m", "init");
          });

          const baseline = yield* captureWorkspaceBaselineSnapshot(repoDir);
          yield* Effect.promise(async () => {
            await NodeFSP.writeFile(allowed, "export function updatedFn(): number { return 2; }\n");
            await NodeFSP.writeFile(
              other,
              "export function tooLarge() { return 99; }\n".padEnd(256 * 1024 + 1),
            );
          });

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
              assert.equal(second.receipt.exportedSymbolSummary, "updatedFn");
            }
          }).pipe(Effect.provide(testLayer));
        } finally {
          clearSubagentGateState(childId);
        }
      }),
  );

  it.effect("steers once on verifyCommand failure and finalizes pass once fixed", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeRepo("coop-receipt-verify-");
      const childId = ThreadId.make("thread:receipt-verify");
      try {
        yield* Effect.promise(() =>
          execFile("git", ["init", "-q"], { cwd: repoDir, windowsHide: true }),
        );
        const baseline = yield* captureWorkspaceBaselineSnapshot(repoDir);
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
      }
    }),
  );
});
