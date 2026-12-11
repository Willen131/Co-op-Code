// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  THREAD_TAG_READ_ONLY,
  ThreadId,
} from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpTieredGateway from "./McpTieredGateway.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import { foldToolOutput, stripAnsiAndProgress } from "./OutputDietFolder.ts";
import * as OutputDietService from "./OutputDietService.ts";
import {
  resolveLockedWorkspaceCwd,
  runWorkspaceCommand,
} from "./toolkits/tokenDiet/execProcess.ts";
import * as TokenDietHandlers from "./toolkits/tokenDiet/handlers.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { TokenDietExecToolkit } from "./toolkits/tokenDiet/tools.ts";

const makeScope = (
  threadId: ThreadId,
  options: { readonly readOnly?: boolean } = {},
): McpInvocationContext.McpThreadInvocationScope => ({
  environmentId: EnvironmentId.make("env-diet"),
  requestNamespace: `ns-${threadId}`,
  thread: {
    threadId,
    providerSessionId: `ps-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
    readOnly: options.readOnly === true,
    mountedProfile: options.readOnly
      ? { tier: "readonly_leaf", prewarmedGroups: [] }
      : { tier: "smart_tiered", prewarmedGroups: [] },
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

describe("OutputDietFolder", () => {
  it("passes through short text and strips ANSI + carriage-return progress", () => {
    const cleaned = stripAnsiAndProgress(
      "\u001b[32mOK\u001b[0m\n10% |██|\r50% |████|\r100% |██████|\nDone",
    );
    assert.equal(cleaned, "OK\nDone");
    const short = foldToolOutput({ text: "hello world", thresholdChars: 3_000 });
    assert.isFalse(short.folded);
    assert.equal(short.text, "hello world");
  });

  it("preserves workspace stack frames verbatim while folding node_modules frames with spoiler tag", () => {
    const workspaceRoot = "/repo/coop";
    const lines = [
      "RUN vitest",
      ...Array.from({ length: 120 }, (_, i) => ` ✓ test/pass-${i}.test.ts`),
      "FAIL apps/server/src/mcp/Foo.test.ts",
      "Error: SQLITE_BUSY database is locked",
      "    at handleQuery (/repo/coop/apps/server/src/mcp/Foo.ts:42:11)",
      ...Array.from(
        { length: 40 },
        (_, i) => `    at internalFrame${i} (/repo/coop/node_modules/effect/dist/index.js:${i}:1)`,
      ),
      "Warning: deprecated API used",
      "Test Files  1 failed (1)",
    ];
    const result = foldToolOutput({
      text: lines.join("\n"),
      command: "vp test run",
      exitCode: 1,
      workspaceRoot,
      refId: "ref_deadbeef",
      thresholdChars: 500,
    });
    assert.isTrue(result.folded);
    assert.include(result.text, "at handleQuery (/repo/coop/apps/server/src/mcp/Foo.ts:42:11)");
    assert.include(result.text, "internal/node_modules frames folded");
    assert.include(result.text, "#ref_deadbeef");
    assert.include(result.text, "SQLITE_BUSY");
    assert.include(result.text, "exit=1");
    assert.include(result.text, "Test Files  1 failed (1)");
  });

  it("folds large JSON arrays into schema + first 2 samples + total count", () => {
    const items = Array.from({ length: 120 }, (_, i) => ({
      id: i,
      name: `item-${i}`,
      payload: "x".repeat(40),
    }));
    const result = foldToolOutput({
      text: JSON.stringify(items, null, 2),
      refId: "ref_json1234",
      thresholdChars: 400,
    });
    assert.isTrue(result.folded);
    assert.include(result.text, "json_array(120)");
    assert.include(result.text, "First 2 items of 120");
    assert.include(result.text, "item-0");
    assert.include(result.text, "item-1");
    assert.notInclude(result.text, "item-50");
  });
});

describe("OutputDietService & tokenDiet toolkit", () => {
  it.effect(
    "isolates refs by thread, allows parent-of-child access, and denies unrelated threads",
    () =>
      Effect.gen(function* () {
        const parentId = ThreadId.make("thread:parent");
        const childId = ThreadId.make("thread:child");
        const strangerId = ThreadId.make("thread:stranger");
        const childShell = {
          ...liveThreadShell(childId),
          lineage: {
            parentThreadId: parentId,
            rootThreadId: parentId,
            relationshipToParent: "subagent" as const,
          },
        };
        const layer = OutputDietService.layer.pipe(
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (id) => Effect.succeed(id === childId ? childShell : null),
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const diet = yield* OutputDietService.OutputDietService;
          const raw = Array.from(
            { length: 120 },
            (_, i) => `line-${i + 1}: ${"a".repeat(35)}`,
          ).join("\n");
          const stored = yield* diet.storeAndFold({
            threadId: childId,
            text: raw,
            thresholdChars: 400,
          });
          assert.isTrue(stored.folded);
          assert.isDefined(stored.refId);

          const own = yield* diet.expandRef(makeScope(childId), {
            refId: `#${stored.refId!}`,
            grep: "line-77",
          });
          assert.equal(own.matchedLines, 1);
          assert.include(own.text, "77: line-77:");

          const parentRead = yield* diet.expandRef(makeScope(parentId), {
            refId: stored.refId!,
            startLine: 10,
            endLine: 12,
          });
          assert.include(parentRead.text, "10: line-10:");

          const denied = yield* diet
            .expandRef(makeScope(strangerId), { refId: stored.refId! })
            .pipe(Effect.flip);
          assert.equal(denied.code, "capability_denied");

          const stats = yield* diet.getThreadSavings(childId);
          assert.isAbove(stats.savedChars, 0);
          yield* diet.gcThread(childId);
          const afterGc = yield* diet
            .expandRef(makeScope(childId), { refId: stored.refId! })
            .pipe(Effect.flip);
          assert.equal(afterGc.code, "invalid_request");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("blocks coop_smart_exec in read-only leaf, plan mode, and workspace escapes", () =>
    Effect.gen(function* () {
      assert.isTrue(McpTieredGateway.MCP_READONLY_LEAF_TOOL_NAMES.has("coop_expand_ref"));
      assert.isFalse(McpTieredGateway.MCP_READONLY_LEAF_TOOL_NAMES.has("coop_smart_exec"));

      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-diet-exec-"));
      try {
        const escapeExit = yield* Effect.exit(resolveLockedWorkspaceCwd(tempDir, ".."));
        assert.isTrue(Exit.isFailure(escapeExit));

        const threadId = ThreadId.make("thread:plan");
        const planShell = {
          ...liveThreadShell(threadId, { runtimeMode: "full-access", interactionMode: "plan" }),
          tags: [THREAD_TAG_READ_ONLY],
        };
        const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(planShell),
        });
        const execLayer = McpToolAccess.HandlersLayer.layer(TokenDietHandlers.layerExec).pipe(
          Layer.provideMerge(threadsLayer),
          Layer.provide(
            Layer.mergeAll(
              OutputDietService.layer,
              Layer.mock(ProjectService.ProjectService)({
                getById: () =>
                  Effect.succeedSome({ id: ProjectId.make("p1"), workspaceRoot: tempDir } as never),
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const built = yield* TokenDietExecToolkit;
          const runSmartExec = (readOnly: boolean) =>
            built
              .handle("coop_smart_exec", { command: "echo hi" })
              .pipe(
                Stream.unwrap,
                Stream.run(Sink.last()),
                Effect.flatMap(Effect.fromOption),
                Effect.provideService(
                  McpInvocationContext.McpInvocationContext,
                  makeScope(threadId, { readOnly }),
                ),
              );
          const leafRes = yield* runSmartExec(true);
          assert.isTrue(leafRes.isFailure);
          assert.equal((leafRes.result as { readonly code: string }).code, "capability_denied");

          const planRes = yield* runSmartExec(false);
          assert.isTrue(planRes.isFailure);
          assert.equal(
            (planRes.result as { readonly code: string }).code,
            "runtime_mode_escalation_denied",
          );
        }).pipe(Effect.provide(execLayer));
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.live("runs a real command and terminates timed-out child process trees cleanly", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-diet-live-"));
      try {
        const ok = yield* runWorkspaceCommand({
          command: `node -e "console.log('diet-ok')"`,
          cwd: tempDir,
          timeoutMs: 10_000,
        });
        assert.equal(ok.exitCode, 0);
        assert.isFalse(ok.timedOut);
        assert.include(ok.rawOutput, "diet-ok");

        const timed = yield* runWorkspaceCommand({
          command: `node -e "setTimeout(() => {}, 30000)"`,
          cwd: tempDir,
          timeoutMs: 600,
        });
        assert.isTrue(timed.timedOut);
        assert.equal(timed.exitCode, 124);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );
});
