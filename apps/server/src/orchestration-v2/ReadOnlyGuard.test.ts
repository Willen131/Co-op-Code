// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import {
  formatRelayRootThreadTag,
  type OrchestrationV2ThreadShell,
  ProviderInstanceId,
  THREAD_TAG_RELAY_NEEDED,
  ThreadId,
} from "@coop-code/contracts";

import { mergePresetTaskPrompt } from "../mcp/OrchestratorMcpService.ts";
import { isProtectedByRelayChain } from "../storageCleanup.ts";
import {
  extractCandidatePathsFromToolInput,
  isAllowedReadOnlyShellCommand,
  isBlockedReadOnlyPathAccess,
  isBlockedReadOnlyToolRequest,
  isPathInsideDir,
  normalizePathForGuard,
} from "./ReadOnlyGuard.ts";

describe("ReadOnlyGuard", () => {
  it("allows pure read and verification commands including safe pipelines", () => {
    const allowed = [
      "git status",
      "git status --short",
      "git diff --stat",
      "git log -n 5 --oneline",
      "git show HEAD:package.json",
      "git rev-parse HEAD",
      "git branch --show-current",
      'rg "ProviderTurnStartService" apps/server/src',
      "vp check",
      "vpr typecheck",
      "vp run typecheck",
      "vp test run apps/server/src/orchestration-v2/ReadOnlyGuard.test.ts",
      "cargo test --lib",
      "cargo fmt --check",
      "ls -la src",
      "Get-ChildItem apps/server/src | Select-Object -First 10",
      "cat README.md | head -n 20",
      "Get-Content package.json",
    ];
    for (const cmd of allowed) {
      assert.isTrue(isAllowedReadOnlyShellCommand(cmd), `Expected allowed: ${cmd}`);
    }
  });

  it("blocks file writes, redirects, compound mutations, git writes, and package installs", () => {
    const blocked = [
      "",
      "git status > out.txt",
      "cat foo.ts >> bar.ts",
      "Get-Content a.ts | Set-Content b.ts",
      "rg foo | Out-File hits.txt",
      "ls; Add-Content log.txt 'x'",
      "git status && rm -rf dist",
      "del secret.txt",
      "Remove-Item -Recurse build",
      "mv a.ts b.ts",
      "cp a.ts b.ts",
      "git checkout -b feat/x",
      "git reset --hard HEAD",
      "git commit -m 'oops'",
      "git clean -fd",
      "git push origin main",
      "git merge main",
      "git rebase main",
      "git stash",
      "git branch new-branch",
      "git diff --output=/tmp/patch",
      "cargo fmt",
      "npm install lodash",
      "pnpm add effect",
      "ls $(whoami)",
      "cat `id`",
    ];
    for (const cmd of blocked) {
      assert.isFalse(isAllowedReadOnlyShellCommand(cmd), `Expected blocked: ${cmd}`);
    }
  });

  it("classifies runtime tool requests for read-only threads", () => {
    assert.isTrue(isBlockedReadOnlyToolRequest({ kind: "file-change" }));
    assert.isTrue(isBlockedReadOnlyToolRequest({ kind: "command", command: "rm -rf src" }));
    assert.isTrue(isBlockedReadOnlyToolRequest({ kind: "permission", toolName: "write_file" }));
    assert.isFalse(isBlockedReadOnlyToolRequest({ kind: "file-read" }));
    assert.isFalse(isBlockedReadOnlyToolRequest({ kind: "command", command: "git diff --stat" }));
    assert.isFalse(isBlockedReadOnlyToolRequest({ kind: "permission", toolName: "read_file" }));
    assert.isFalse(isBlockedReadOnlyToolRequest({ kind: "permission", toolName: "WebFetch" }));
    assert.isFalse(isBlockedReadOnlyToolRequest({ kind: "permission", toolName: "Skill" }));
    assert.isTrue(isBlockedReadOnlyToolRequest({ kind: "permission", toolName: "Agent" }));
    assert.isFalse(isBlockedReadOnlyToolRequest({ kind: "permission", toolName: "WebSearch" }));
    assert.isFalse(isBlockedReadOnlyToolRequest({ kind: "permission", toolName: "web_fetch" }));
    assert.isFalse(
      isBlockedReadOnlyToolRequest({ kind: "permission", toolName: "coop_web_fetch" }),
    );
    assert.isTrue(isBlockedReadOnlyToolRequest({ kind: "permission", toolName: "Write" }));
    assert.isTrue(isBlockedReadOnlyToolRequest({ kind: "permission", toolName: "Edit" }));
    assert.isTrue(isBlockedReadOnlyToolRequest({ kind: "permission", toolName: "Bash" }));
    assert.isTrue(isBlockedReadOnlyToolRequest({ kind: "permission", toolName: "NotebookEdit" }));
  });

  it("extracts candidate paths and enforces case-insensitive and prefix-safe path boundaries", () => {
    const extracted = extractCandidatePathsFromToolInput({
      file_path: "/tmp/a.png",
      path: "/tmp/b",
      filePath: "C:\\Users\\Alice\\Attachments\\c.png",
      pattern: "attachments/**",
      dir: "/tmp/d",
      directory: "/tmp/e",
      target: "/tmp/f",
      cwd: "/tmp/g",
      glob: "*attachments*",
    });
    assert.deepEqual(extracted, [
      "/tmp/a.png",
      "/tmp/b",
      "C:\\Users\\Alice\\Attachments\\c.png",
      "attachments/**",
      "/tmp/d",
      "/tmp/e",
      "/tmp/f",
      "/tmp/g",
      "*attachments*",
    ]);

    assert.equal(
      normalizePathForGuard("C:\\Users\\Alice\\Attachments\\File.PNG"),
      "c:/users/alice/attachments/file.png",
    );
    assert.isTrue(
      isPathInsideDir("C:\\Users\\Alice\\Attachments\\File.PNG", "c:/users/alice/attachments"),
    );
    assert.isFalse(
      isPathInsideDir(
        "C:\\Users\\Alice\\Attachments-Public\\File.PNG",
        "C:\\Users\\Alice\\Attachments",
      ),
    );
    assert.isFalse(
      isBlockedReadOnlyPathAccess({
        targetPath: "C:\\Users\\Alice\\Attachments\\Allowed.PNG",
        attachmentsDir: "c:/users/alice/attachments",
        allowedAttachmentPaths: new Set(["c:/users/alice/attachments/allowed.png"]),
      }),
    );
  });

  it("blocks unauthorized attachment reads, directory listings, globs, and symlinks while allowing exact allowlisted files", () => {
    const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-ro-guard-"));
    try {
      const userdataDir = NodePath.join(tempRoot, "userdata");
      const attachmentsDir = NodePath.join(userdataDir, "attachments");
      const siblingDir = NodePath.join(userdataDir, "attachments-public");
      const workspaceDir = NodePath.join(tempRoot, "workspace");
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });
      NodeFS.mkdirSync(siblingDir, { recursive: true });
      NodeFS.mkdirSync(workspaceDir, { recursive: true });

      const allowedFile = NodePath.join(attachmentsDir, "thread-a-allowed.png");
      const otherThreadFile = NodePath.join(attachmentsDir, "thread-b-secret.png");
      const siblingFile = NodePath.join(siblingDir, "readme.md");
      NodeFS.writeFileSync(allowedFile, "ok");
      NodeFS.writeFileSync(otherThreadFile, "secret");
      NodeFS.writeFileSync(siblingFile, "public");

      const symlinkedDir = NodePath.join(workspaceDir, "linked-attachments");
      NodeFS.symlinkSync(attachmentsDir, symlinkedDir, "junction");

      const allowlist = new Set([normalizePathForGuard(allowedFile)]);

      assert.isTrue(
        isBlockedReadOnlyToolRequest({
          kind: "file-read",
          targetPaths: [attachmentsDir],
          attachmentsDir,
          allowedAttachmentPaths: new Set([attachmentsDir, allowedFile]),
        }),
      );
      assert.isTrue(
        isBlockedReadOnlyToolRequest({
          kind: "permission",
          toolName: "glob",
          targetPaths: ["attachments/**"],
          attachmentsDir,
          allowedAttachmentPaths: allowlist,
        }),
      );
      assert.isTrue(
        isBlockedReadOnlyToolRequest({
          kind: "permission",
          toolName: "grep",
          targetPaths: [NodePath.join(userdataDir, "*attachments*")],
          attachmentsDir,
          allowedAttachmentPaths: allowlist,
        }),
      );
      assert.isTrue(
        isBlockedReadOnlyToolRequest({
          kind: "file-read",
          targetPaths: [otherThreadFile],
          attachmentsDir,
          allowedAttachmentPaths: allowlist,
        }),
      );
      assert.isTrue(
        isBlockedReadOnlyToolRequest({
          kind: "file-read",
          targetPaths: [NodePath.join(symlinkedDir, "thread-b-secret.png")],
          attachmentsDir,
          allowedAttachmentPaths: allowlist,
        }),
      );
      assert.isTrue(
        isBlockedReadOnlyToolRequest({
          kind: "file-read",
          targetPaths: [NodePath.join(symlinkedDir, "future-file.png")],
          attachmentsDir,
          allowedAttachmentPaths: allowlist,
        }),
      );
      assert.isFalse(
        isBlockedReadOnlyToolRequest({
          kind: "file-read",
          targetPaths: [allowedFile],
          attachmentsDir,
          allowedAttachmentPaths: allowlist,
        }),
      );
      assert.isFalse(
        isBlockedReadOnlyToolRequest({
          kind: "file-read",
          targetPaths: [siblingFile],
          attachmentsDir,
          allowedAttachmentPaths: allowlist,
        }),
      );

      assert.isTrue(
        isBlockedReadOnlyToolRequest({
          kind: "command",
          command: `ls "${attachmentsDir}"`,
          attachmentsDir,
          allowedAttachmentPaths: allowlist,
        }),
      );
      assert.isTrue(
        isBlockedReadOnlyToolRequest({
          kind: "command",
          command: `cat "${otherThreadFile}"`,
          attachmentsDir,
          allowedAttachmentPaths: allowlist,
        }),
      );
      assert.isTrue(
        isBlockedReadOnlyToolRequest({
          kind: "command",
          command: `rg secret "${attachmentsDir}"`,
          attachmentsDir,
          allowedAttachmentPaths: allowlist,
        }),
      );
      assert.isTrue(
        isBlockedReadOnlyToolRequest({
          kind: "command",
          command: "gci attachments",
          attachmentsDir,
          allowedAttachmentPaths: allowlist,
        }),
      );
      assert.isFalse(
        isBlockedReadOnlyToolRequest({
          kind: "command",
          command: `cat "${allowedFile}"`,
          attachmentsDir,
          allowedAttachmentPaths: allowlist,
        }),
      );
      assert.isFalse(
        isBlockedReadOnlyToolRequest({
          kind: "command",
          command: `ls "${siblingDir}"`,
          attachmentsDir,
          allowedAttachmentPaths: allowlist,
        }),
      );
    } finally {
      NodeFS.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("Preset delegation merge and relay worktree cleanup protection", () => {
  it("merges preset instructions, deduplicated skills, and caller task in 3 layers", () => {
    const prompt = mergePresetTaskPrompt(
      {
        id: "auditor",
        name: "Auditor",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex-default"),
          model: "gpt-5.4",
        },
        readOnly: true,
        maxContextTokens: 64_000,
        maxTurnsFallback: 10,
        instructions: "Always verify edge cases.",
        skills: ["systematic-debugging", "token-audit"],
      },
      {
        task: "Check auth module.",
        skills: ["token-audit", "requesting-code-review"],
      },
    );
    assert.equal(
      prompt,
      [
        "Always verify edge cases.",
        "Activate and follow these skills: `systematic-debugging`, `token-audit`, `requesting-code-review`.",
        "Check auth module.",
      ].join("\n\n"),
    );
  });

  it("protects worktrees referenced by unarchived relay chains and releases once archived", () => {
    const parentId = ThreadId.make("thread:relay-parent");
    const baton1Id = ThreadId.make("thread:relay-baton-1");
    const baton2Id = ThreadId.make("thread:relay-baton-2");
    const makeShell = (
      id: ThreadId,
      tags: ReadonlyArray<string>,
      archived = false,
      settled = false,
    ) =>
      ({
        id,
        tags: [...tags],
        archivedAt: archived ? ("2026-12-06T08:00:00Z" as never) : null,
        deletedAt: null,
        settledAt: settled ? ("2026-12-06T08:00:00Z" as never) : null,
        lineage: {
          parentThreadId: parentId,
          rootThreadId: parentId,
          relationshipToParent: "subagent",
        },
      }) as unknown as OrchestrationV2ThreadShell;

    const baton1 = makeShell(baton1Id, [
      formatRelayRootThreadTag(baton1Id),
      THREAD_TAG_RELAY_NEEDED,
    ]);
    const baton2 = makeShell(baton2Id, [formatRelayRootThreadTag(baton1Id)], false);
    const parent = makeShell(parentId, [], false, false);

    assert.isTrue(isProtectedByRelayChain([baton1], [parent, baton1]));
    const archivedBaton1 = makeShell(baton1Id, [formatRelayRootThreadTag(baton1Id)], true, true);
    assert.isTrue(isProtectedByRelayChain([archivedBaton1], [parent, archivedBaton1, baton2]));

    const archivedBaton2 = makeShell(baton2Id, [formatRelayRootThreadTag(baton1Id)], true, true);
    const settledParent = makeShell(parentId, [], true, true);
    assert.isFalse(
      isProtectedByRelayChain([archivedBaton1], [settledParent, archivedBaton1, archivedBaton2]),
    );
  });
});
