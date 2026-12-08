// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";

import type { ChatAttachment } from "@coop-code/contracts";

import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
  resolveAttachmentPathById,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import { isPathInsideDir, normalizePathForGuard } from "./ReadOnlyGuard.ts";

export interface AuthorizedDelegationAttachment {
  readonly attachment: ChatAttachment;
  readonly canonicalPath: string;
}

export interface ResolveDelegationAttachmentsResult {
  readonly authorized: ReadonlyArray<AuthorizedDelegationAttachment>;
  readonly rejectedIds: ReadonlyArray<string>;
  readonly allowedAttachmentPaths: ReadonlySet<string>;
}

function resolveExistingAttachmentFile(input: {
  readonly attachmentsDir: string;
  readonly attachment: ChatAttachment;
}): string | null {
  const byAttachment = resolveAttachmentPath({
    attachmentsDir: input.attachmentsDir,
    attachment: input.attachment,
  });
  if (byAttachment !== null && NodeFS.existsSync(byAttachment)) {
    return byAttachment;
  }
  return resolveAttachmentPathById({
    attachmentsDir: input.attachmentsDir,
    attachmentId: input.attachment.id,
  });
}

function isRegularFile(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolveAuthorizedDelegationAttachments(input: {
  readonly attachmentsDir: string;
  readonly parentThreadId: string;
  readonly allowedAncestorThreadIds?: ReadonlyArray<string> | undefined;
  readonly parentMessages: ReadonlyArray<{ readonly attachments: ReadonlyArray<ChatAttachment> }>;
  readonly attachmentIds: ReadonlyArray<string>;
}): ResolveDelegationAttachmentsResult {
  const authorized: Array<AuthorizedDelegationAttachment> = [];
  const rejectedIds: Array<string> = [];
  const allowedAttachmentPaths = new Set<string>();

  if (input.attachmentIds.length === 0) {
    return { authorized, rejectedIds, allowedAttachmentPaths };
  }

  const trimmedAttachmentsDir = input.attachmentsDir.trim();
  const normAttachmentsDir = normalizePathForGuard(trimmedAttachmentsDir);

  const allowedSegments = new Set<string>();
  for (const threadId of [input.parentThreadId, ...(input.allowedAncestorThreadIds ?? [])]) {
    const segment = toSafeThreadAttachmentSegment(threadId);
    if (segment !== null) {
      allowedSegments.add(segment);
    }
  }

  const parentAttachmentsById = new Map<string, ChatAttachment>();
  for (const message of input.parentMessages) {
    for (const attachment of message.attachments) {
      if (!parentAttachmentsById.has(attachment.id)) {
        parentAttachmentsById.set(attachment.id, attachment);
      }
    }
  }

  const seenIds = new Set<string>();
  for (const rawId of input.attachmentIds) {
    const trimmedId = rawId.trim();
    if (seenIds.has(trimmedId)) {
      continue;
    }
    seenIds.add(trimmedId);

    if (trimmedAttachmentsDir.length === 0 || normAttachmentsDir.length === 0) {
      rejectedIds.push(rawId);
      continue;
    }

    const attachment = parentAttachmentsById.get(trimmedId);
    if (attachment === undefined) {
      rejectedIds.push(rawId);
      continue;
    }

    const idThreadSegment = parseThreadSegmentFromAttachmentId(attachment.id);
    if (idThreadSegment === null || !allowedSegments.has(idThreadSegment)) {
      rejectedIds.push(rawId);
      continue;
    }

    const diskPath = resolveExistingAttachmentFile({
      attachmentsDir: trimmedAttachmentsDir,
      attachment,
    });
    if (diskPath === null || !isRegularFile(diskPath)) {
      rejectedIds.push(rawId);
      continue;
    }

    const canonicalPath = normalizePathForGuard(diskPath);
    if (
      canonicalPath.length === 0 ||
      canonicalPath === normAttachmentsDir ||
      !isPathInsideDir(canonicalPath, normAttachmentsDir)
    ) {
      rejectedIds.push(rawId);
      continue;
    }

    authorized.push({ attachment, canonicalPath });
    allowedAttachmentPaths.add(canonicalPath);
  }

  return { authorized, rejectedIds, allowedAttachmentPaths };
}
