// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { ChatAttachmentId, type ChatAttachment } from "@coop-code/contracts";

import { createAttachmentId } from "../attachmentStore.ts";
import { resolveAuthorizedDelegationAttachments } from "./DelegatedAttachmentAuth.ts";
import { normalizePathForGuard } from "./ReadOnlyGuard.ts";

function makeImageAttachment(id: string, name: string): ChatAttachment {
  return {
    type: "image",
    id: ChatAttachmentId.make(id),
    name,
    mimeType: "image/png",
    sizeBytes: 12,
  };
}

describe("DelegatedAttachmentAuth", () => {
  it("authorizes parent and relay ancestor attachments while rejecting cross-thread and unreferenced ids", () => {
    const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-deleg-auth-"));
    try {
      const attachmentsDir = NodePath.join(tempRoot, "attachments");
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });

      const parentThreadId = "thread:parent-main";
      const ancestorThreadId = "thread:relay-root";
      const foreignThreadId = "thread:other-user";

      const parentAttId = createAttachmentId(parentThreadId, "png")!;
      const ancestorAttId = createAttachmentId(ancestorThreadId, "png")!;
      const foreignAttId = createAttachmentId(foreignThreadId, "png")!;
      const unreferencedParentAttId = createAttachmentId(parentThreadId, "png")!;
      const missingDiskAttId = createAttachmentId(parentThreadId, "png")!;

      const parentFile = NodePath.join(attachmentsDir, `${parentAttId}.png`);
      const ancestorFile = NodePath.join(attachmentsDir, `${ancestorAttId}.png`);
      const foreignFile = NodePath.join(attachmentsDir, `${foreignAttId}.png`);
      const unreferencedFile = NodePath.join(attachmentsDir, `${unreferencedParentAttId}.png`);
      NodeFS.writeFileSync(parentFile, "parent-img");
      NodeFS.writeFileSync(ancestorFile, "ancestor-img");
      NodeFS.writeFileSync(foreignFile, "foreign-img");
      NodeFS.writeFileSync(unreferencedFile, "unreferenced-img");

      const parentAtt = makeImageAttachment(parentAttId, "parent.png");
      const ancestorAtt = makeImageAttachment(ancestorAttId, "ancestor.png");
      const foreignAtt = makeImageAttachment(foreignAttId, "foreign.png");
      const missingDiskAtt = makeImageAttachment(missingDiskAttId, "missing.png");

      const result = resolveAuthorizedDelegationAttachments({
        attachmentsDir,
        parentThreadId,
        allowedAncestorThreadIds: [ancestorThreadId],
        parentMessages: [{ attachments: [parentAtt, ancestorAtt, foreignAtt, missingDiskAtt] }],
        attachmentIds: [
          parentAttId,
          ancestorAttId,
          foreignAttId,
          unreferencedParentAttId,
          missingDiskAttId,
          "forged-not-a-valid-id",
        ],
      });

      assert.deepEqual(
        result.authorized.map((entry) => entry.attachment.id),
        [parentAtt.id, ancestorAtt.id],
      );
      assert.isTrue(result.allowedAttachmentPaths.has(normalizePathForGuard(parentFile)));
      assert.isTrue(result.allowedAttachmentPaths.has(normalizePathForGuard(ancestorFile)));
      assert.equal(result.allowedAttachmentPaths.size, 2);
      assert.deepEqual(result.rejectedIds, [
        foreignAttId,
        unreferencedParentAttId,
        missingDiskAttId,
        "forged-not-a-valid-id",
      ]);
    } finally {
      NodeFS.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("rejects symlinks escaping attachmentsDir and deduplicates repeated ids", () => {
    const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-deleg-sym-"));
    try {
      const attachmentsDir = NodePath.join(tempRoot, "attachments");
      const outsideDir = NodePath.join(tempRoot, "outside");
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });
      NodeFS.mkdirSync(outsideDir, { recursive: true });

      const parentThreadId = "thread:parent-sym";
      const validId = createAttachmentId(parentThreadId, "png")!;
      const escapedId = createAttachmentId(parentThreadId, "png")!;

      const validFile = NodePath.join(attachmentsDir, `${validId}.png`);
      const outsideSecret = NodePath.join(outsideDir, "secret.txt");
      const escapedPath = NodePath.join(attachmentsDir, `${escapedId}.png`);
      NodeFS.writeFileSync(validFile, "valid-img");
      NodeFS.writeFileSync(outsideSecret, "top-secret");

      try {
        NodeFS.symlinkSync(outsideSecret, escapedPath, "file");
      } catch {
        // Fallback for Windows hosts without file-symlink privilege.
        NodeFS.symlinkSync(outsideDir, escapedPath, "junction");
      }

      const validAtt = makeImageAttachment(validId, "valid.png");
      const escapedAtt = makeImageAttachment(escapedId, "escaped.png");

      const result = resolveAuthorizedDelegationAttachments({
        attachmentsDir,
        parentThreadId,
        parentMessages: [{ attachments: [validAtt, escapedAtt] }],
        attachmentIds: [validId, validId, escapedId],
      });

      assert.deepEqual(
        result.authorized.map((entry) => entry.attachment.id),
        [validAtt.id],
      );
      assert.deepEqual(result.rejectedIds, [escapedId]);
      assert.equal(result.allowedAttachmentPaths.size, 1);
      assert.isTrue(result.allowedAttachmentPaths.has(normalizePathForGuard(validFile)));
    } finally {
      NodeFS.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
