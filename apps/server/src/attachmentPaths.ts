// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export function normalizeAttachmentRelativePath(rawRelativePath: string): string | null {
  const normalized = NodePath.normalize(rawRelativePath).replace(/^[/\\]+/, "");
  if (normalized.length === 0 || normalized.startsWith("..") || normalized.includes("\0")) {
    return null;
  }
  return normalized.replace(/\\/g, "/");
}

export function resolveAttachmentRelativePath(input: {
  readonly attachmentsDir: string;
  readonly relativePath: string;
}): string | null {
  const normalizedRelativePath = normalizeAttachmentRelativePath(input.relativePath);
  if (!normalizedRelativePath) {
    return null;
  }

  const attachmentsRoot = NodePath.resolve(input.attachmentsDir);
  const filePath = NodePath.resolve(NodePath.join(attachmentsRoot, normalizedRelativePath));
  if (!filePath.startsWith(`${attachmentsRoot}${NodePath.sep}`)) {
    return null;
  }
  try {
    const root = NodeFS.statSync(attachmentsRoot, { throwIfNoEntry: false });
    if (!root) {
      return NodeFS.lstatSync(attachmentsRoot, { throwIfNoEntry: false }) ? null : filePath;
    }
    if (!root.isDirectory()) return null;

    const physicalRoot = NodeFS.realpathSync.native(attachmentsRoot);
    const physicalPrefix = NodePath.join(physicalRoot, NodePath.sep);
    let current = attachmentsRoot;
    for (const segment of NodePath.relative(attachmentsRoot, filePath).split(NodePath.sep)) {
      current = NodePath.join(current, segment);
      const entry = NodeFS.lstatSync(current, { throwIfNoEntry: false });
      if (!entry) return filePath;
      if (current === filePath && entry.isSymbolicLink()) return null;
      const physicalPath = NodeFS.realpathSync.native(current);
      if (!physicalPath.startsWith(physicalPrefix)) return null;
    }
    return filePath;
  } catch {
    return null;
  }
}
