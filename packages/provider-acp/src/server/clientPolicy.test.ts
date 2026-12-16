// @effect-diagnostics nodeBuiltinImport:off
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as NodePath from "node:path";

import {
  acpChangedPathsOfToolCall,
  acpClientExecuteDisposition,
  acpMutationStaysInWorkspace,
  acpPermissionDisposition,
  makeAcpClientPolicyGrants,
  mergeAcpChangedPaths,
  type AcpRuntimePolicy,
} from "./clientPolicy.ts";

function permissionRequest(
  kind: NonNullable<EffectAcpSchema.RequestPermissionRequest["toolCall"]["kind"]>,
  locations?: ReadonlyArray<EffectAcpSchema.ToolCallLocation>,
): EffectAcpSchema.RequestPermissionRequest {
  return {
    options: [],
    sessionId: "permission-session",
    toolCall: {
      kind,
      ...(locations === undefined ? {} : { locations }),
      toolCallId: "permission-tool-call",
    },
  };
}

describe("acpPermissionDisposition", () => {
  const cwd = NodePath.resolve(process.cwd(), "acp-permission-workspace");
  const writableRoot = NodePath.resolve(process.cwd(), "acp-additional-writable-root");
  const policy: AcpRuntimePolicy = {
    runtimeMode: "full-access",
    cwd,
    approvalPolicy: "never",
    sandboxPolicy: {
      type: "workspaceWrite",
      writableRoots: [writableRoot],
      networkAccess: false,
    },
  };

  it("auto-allows mutations only when every location is in cwd or an additional writable root", () => {
    assert.equal(
      acpPermissionDisposition(policy, permissionRequest("edit", [{ path: "src/index.ts" }])),
      "allow",
    );
    assert.equal(
      acpPermissionDisposition(
        policy,
        permissionRequest("delete", [{ path: NodePath.join(writableRoot, "generated.ts") }]),
      ),
      "allow",
    );
    assert.equal(
      acpPermissionDisposition(
        policy,
        permissionRequest("move", [
          { path: NodePath.join(cwd, "from.ts") },
          { path: NodePath.join(writableRoot, "to.ts") },
        ]),
      ),
      "allow",
    );
  });

  it("denies missing or out-of-root mutation locations", () => {
    const outside = NodePath.resolve(process.cwd(), "outside-acp-permission-workspace", "file.ts");
    assert.equal(acpPermissionDisposition(policy, permissionRequest("edit")), "deny");
    const skill = NodePath.resolve(cwd, "../home/.gemini/config/skills/review/SKILL.md");
    assert.equal(
      acpPermissionDisposition(policy, permissionRequest("edit", [{ path: skill }])),
      "deny",
    );
    assert.equal(
      acpPermissionDisposition(policy, permissionRequest("delete", [{ path: "../escape.ts" }])),
      "deny",
    );
    assert.equal(
      acpPermissionDisposition(
        policy,
        permissionRequest("move", [{ path: NodePath.join(cwd, "inside.ts") }, { path: outside }]),
      ),
      "deny",
    );
  });

  it("keeps non-mutating workspace permissions and denials unchanged", () => {
    assert.equal(acpPermissionDisposition(policy, permissionRequest("read")), "allow");
    assert.equal(acpPermissionDisposition(policy, permissionRequest("execute")), "deny");
  });

  it("keeps plan, explicit prompts and command restrictions across policy changes", () => {
    const execute = permissionRequest("execute");
    const edit = permissionRequest("edit", [{ path: "src/a.ts" }]);
    const full = { runtimeMode: "full-access", cwd } as const;
    const readOnlyPlan = {
      ...full,
      interactionMode: "plan",
      approvalPolicy: "never",
      sandboxPolicy: { type: "readOnly" },
    } as const;
    assert.equal(acpClientExecuteDisposition(readOnlyPlan), "deny");
    for (const request of [execute, edit]) {
      assert.equal(acpPermissionDisposition(readOnlyPlan, request), "deny");
      assert.equal(
        acpPermissionDisposition(readOnlyPlan, {
          ...request,
          _meta: { fullAccessOverride: "ask_rule" },
        }),
        "deny",
      );
    }
    assert.notEqual(acpPermissionDisposition({ ...full, interactionMode: "plan" }, edit), "allow");
    assert.equal(acpPermissionDisposition({ ...full, approvalPolicy: "on-request" }, edit), "ask");
    assert.equal(
      acpPermissionDisposition({ ...full, sandboxPolicy: { type: "readOnly" } }, edit),
      "deny",
    );
    for (const sandboxPolicy of [undefined, { type: "dangerFullAccess" }]) {
      const edits = {
        ...full,
        runtimeMode: "auto-accept-edits",
        approvalPolicy: "never",
        sandboxPolicy,
      } as const;
      assert.equal(acpPermissionDisposition(edits, edit), "allow");
      assert.notEqual(acpPermissionDisposition(edits, execute), "allow");
      assert.notEqual(
        acpPermissionDisposition(edits, permissionRequest("edit", [{ path: "../out" }])),
        "allow",
      );
    }
    for (const fullAccessOverride of ["ask_rule", "provider_check"]) {
      assert.equal(
        acpPermissionDisposition(full, { ...execute, _meta: { fullAccessOverride } }),
        "ask",
      );
    }
  });

  it("auto-accept-edits approves in-workspace file changes and asks for unknown or outside paths", () => {
    const outside = NodePath.resolve(cwd, "..", "outside.ts");
    const autoAcceptEdits: AcpRuntimePolicy = {
      runtimeMode: "auto-accept-edits",
      cwd,
      workspace: { extraRoots: [writableRoot] },
    };
    for (const kind of ["edit", "delete", "move"] as const) {
      assert.equal(
        acpPermissionDisposition(autoAcceptEdits, permissionRequest(kind, [{ path: "src/a.ts" }])),
        "allow",
      );
      assert.equal(
        acpPermissionDisposition(
          autoAcceptEdits,
          permissionRequest(kind, [{ path: NodePath.join(writableRoot, "ok.ts") }]),
        ),
        "allow",
      );
      assert.equal(acpPermissionDisposition(autoAcceptEdits, permissionRequest(kind)), "ask");
      assert.equal(
        acpPermissionDisposition(autoAcceptEdits, permissionRequest(kind, [{ path: outside }])),
        "ask",
      );
    }
    for (const kind of ["execute", "fetch", "other"] as const) {
      assert.equal(acpPermissionDisposition(autoAcceptEdits, permissionRequest(kind)), "ask");
    }
    assert.equal(acpPermissionDisposition(autoAcceptEdits, permissionRequest("read")), "allow");
    assert.equal(
      acpPermissionDisposition(
        { ...autoAcceptEdits, approvalPolicy: "on-request" },
        permissionRequest("edit", [{ path: "src/a.ts" }]),
      ),
      "ask",
    );
  });

  it("extracts changed paths from locations, diff changes, and rawInput and fails closed on uncheckable inputs", () => {
    assert.deepEqual(
      acpChangedPathsOfToolCall({
        locations: [{ path: "a.ts" }],
        content: [
          {
            type: "diff",
            changes: [
              { operation: "move", oldPath: "old.ts", path: "new.ts" },
              { operation: "copy", oldPath: "../outside.ts", path: "copied.ts" },
              { operation: "modify", path: "a.ts" },
            ],
          },
        ],
        rawInput: { file_path: "raw.ts" },
      }),
      ["a.ts", "old.ts", "new.ts", "copied.ts", "raw.ts"],
    );
    assert.equal(acpChangedPathsOfToolCall({ rawInput: { path: "~/secret.txt" } }), "unknown");
    assert.equal(
      acpChangedPathsOfToolCall({ rawInput: { path: "file:///etc/passwd" } }),
      "unknown",
    );
    assert.equal(acpChangedPathsOfToolCall({ rawInput: { path: "bad\0name" } }), "unknown");
    assert.equal(
      acpChangedPathsOfToolCall({ content: [{ type: "diff", changes: [{ operation: "chmod" }] }] }),
      "unknown",
    );
    assert.equal(mergeAcpChangedPaths(["a.ts"], "unknown"), "unknown");
    assert.equal(
      acpMutationStaysInWorkspace({ runtimeMode: "auto-accept-edits", cwd }, {}, "unknown"),
      false,
    );
  });

  it("auto-allows read-kind permission requests under on-request approval", () => {
    const onRequest = { ...policy, approvalPolicy: "on-request" };
    for (const [runtimePolicy, nonRead] of [
      [onRequest, "ask"],
      [{ ...onRequest, sandboxPolicy: { type: "readOnly" } }, "deny"],
      [{ runtimeMode: "approval-required", cwd }, "ask"],
    ] as const) {
      for (const kind of ["read", "search", "think"] as const) {
        assert.equal(acpPermissionDisposition(runtimePolicy, permissionRequest(kind)), "allow");
      }
      for (const kind of ["edit", "delete", "move", "execute", "fetch", "other"] as const) {
        assert.equal(acpPermissionDisposition(runtimePolicy, permissionRequest(kind)), nonRead);
      }
    }
  });

  it.effect("denies mutations through workspace symlinks that escape the writable roots", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "coop-acp-permission-workspace-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "coop-acp-permission-outside-",
      });
      const outsideFile = path.join(outside, "existing.ts");
      yield* fileSystem.writeFileString(outsideFile, "outside");
      yield* fileSystem.symlink(outsideFile, path.join(workspace, "linked-file.ts"));
      yield* fileSystem.symlink(outside, path.join(workspace, "linked-directory"));

      const realPolicy: AcpRuntimePolicy = {
        runtimeMode: "full-access",
        cwd: workspace,
        approvalPolicy: "never",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [],
          networkAccess: false,
        },
      };

      assert.equal(
        acpPermissionDisposition(
          realPolicy,
          permissionRequest("edit", [{ path: "linked-file.ts" }]),
        ),
        "deny",
      );
      assert.equal(
        acpPermissionDisposition(
          realPolicy,
          permissionRequest("edit", [{ path: "linked-directory/new-file.ts" }]),
        ),
        "deny",
        "a missing leaf below an escaping directory symlink must not be auto-approved",
      );
      assert.equal(
        acpPermissionDisposition(
          realPolicy,
          permissionRequest("edit", [{ path: "linked-directory/../escaped-file.ts" }]),
        ),
        "deny",
        "physical symlink traversal must be resolved before parent segments",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows existing and new files beneath canonical writable roots", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "coop-acp-permission-workspace-",
      });
      const workspaceLinkParent = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "coop-acp-permission-link-parent-",
      });
      const workspaceLink = path.join(workspaceLinkParent, "workspace-link");
      yield* fileSystem.makeDirectory(path.join(workspace, "src"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(workspace, "src", "existing.ts"), "existing");
      yield* fileSystem.symlink(workspace, workspaceLink);

      const realPolicy: AcpRuntimePolicy = {
        runtimeMode: "full-access",
        cwd: workspaceLink,
        approvalPolicy: "never",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [],
          networkAccess: false,
        },
      };

      assert.equal(
        acpPermissionDisposition(
          realPolicy,
          permissionRequest("edit", [{ path: "src/existing.ts" }]),
        ),
        "allow",
      );
      assert.equal(
        acpPermissionDisposition(
          realPolicy,
          permissionRequest("edit", [{ path: "src/generated/new-file.ts" }]),
        ),
        "allow",
        "non-existent descendants of a real in-root ancestor remain writable",
      );
      assert.equal(
        acpPermissionDisposition(
          realPolicy,
          permissionRequest("edit", [{ path: "src/../src/existing.ts" }]),
        ),
        "allow",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("client terminal disposition", () => {
  const cwd = NodePath.resolve(process.cwd(), "acp-client-policy-workspace");

  it("asks in approval-required and auto-accept-edits, allows in auto and full access", () => {
    assert.equal(acpClientExecuteDisposition({ runtimeMode: "approval-required", cwd }), "ask");
    assert.equal(acpClientExecuteDisposition({ runtimeMode: "auto-accept-edits", cwd }), "ask");
    assert.equal(acpClientExecuteDisposition({ runtimeMode: "auto", cwd }), "allow");
    assert.equal(acpClientExecuteDisposition({ runtimeMode: "full-access", cwd }), "allow");
  });

  it("denies terminals under explicit read-only and workspace-write sandboxes", () => {
    for (const sandboxPolicy of [
      { type: "readOnly" },
      { type: "workspaceWrite", writableRoots: [], networkAccess: false },
    ]) {
      assert.equal(
        acpClientExecuteDisposition({
          runtimeMode: "full-access",
          cwd,
          approvalPolicy: "never",
          sandboxPolicy,
        }),
        "deny",
      );
    }
  });
});

describe("makeAcpClientPolicyGrants", () => {
  it("grants terminals only from execute approvals, never from any other approved kind", () => {
    const grants = makeAcpClientPolicyGrants();
    for (const toolKind of ["read", "edit", "switch_mode", "other", "unknown", "browse"]) {
      grants.recordApproval({ toolKind, scope: "session", turnKey: "turn-1" });
    }
    assert.isFalse(grants.consumeExecute("turn-1"));
    grants.recordApproval({ toolKind: "execute", scope: "turn", turnKey: "turn-1" });
    assert.isTrue(grants.consumeExecute("turn-1"));
    assert.isFalse(grants.consumeExecute("turn-1"));
    grants.recordApproval({ toolKind: "execute", scope: "turn", turnKey: "turn-1" });
    grants.recordApproval({ toolKind: "execute", scope: "turn", turnKey: "turn-1" });
    assert.isFalse(grants.consumeExecute("turn-2"));
    assert.isFalse(grants.consumeExecute(null));
    assert.isTrue(grants.consumeExecute("turn-1"));
    assert.isTrue(grants.consumeExecute("turn-1"));
    assert.isFalse(grants.consumeExecute("turn-1"));
  });

  it("keeps accept-for-session command grants across turns", () => {
    const grants = makeAcpClientPolicyGrants();
    grants.recordApproval({ toolKind: "execute", scope: "session", turnKey: "turn-1" });
    assert.isTrue(grants.consumeExecute("turn-9"));
    assert.isTrue(grants.consumeExecute(null));
    grants.recordApproval({ toolKind: "execute", scope: "turn", turnKey: "turn-9" });
    grants.clear();
    assert.isFalse(grants.consumeExecute("turn-9"));
    assert.isFalse(grants.consumeExecute(null));
  });

  it("drops a turn's command grant when a later turn approves one", () => {
    const grants = makeAcpClientPolicyGrants();
    grants.recordApproval({ toolKind: "execute", scope: "turn", turnKey: "turn-1" });
    grants.recordApproval({ toolKind: "execute", scope: "turn", turnKey: "turn-2" });
    assert.isFalse(grants.consumeExecute("turn-1"));
    assert.isTrue(grants.consumeExecute("turn-2"));
  });
});
