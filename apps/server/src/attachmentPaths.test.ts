// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@coop-code/shared/HostProcess";
import { describe, expect, it } from "vite-plus/test";

import {
  normalizeAttachmentRelativePath,
  resolveAttachmentRelativePath,
} from "./attachmentPaths.ts";

type Sandbox = { root: string; outside: string; secret: string; inside: string };

const withSandbox = (run: (sandbox: Sandbox) => void) => {
  const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-attachment-paths-"));
  const root = NodePath.join(base, "attachments");
  const outside = NodePath.join(base, "attachments-outside");
  const inside = NodePath.join(root, "thread-1");
  const secret = NodePath.join(outside, "secret.txt");
  NodeFS.mkdirSync(inside, { recursive: true });
  NodeFS.mkdirSync(outside);
  NodeFS.writeFileSync(secret, "secret");
  try {
    run({ root, outside, secret, inside });
  } finally {
    NodeFS.rmSync(base, { recursive: true, force: true });
  }
};

const dirLinkType = HostProcess.Platform.defaultValue() === "win32" ? "junction" : "dir";

const link = (target: string, at: string, type: "dir" | "junction" | "file") =>
  NodeFS.symlinkSync(target, at, type);

describe("normalizeAttachmentRelativePath", () => {
  it("keeps nested paths and drops traversal, root-only and NUL input", () => {
    expect(normalizeAttachmentRelativePath("thread-1\\shot.png")).toBe("thread-1/shot.png");
    for (const raw of [
      "..",
      "../attachments-outside/secret.txt",
      "a/../../secret.txt",
      "/..",
      "/",
      "a\0b",
    ]) {
      expect(normalizeAttachmentRelativePath(raw)).toBeNull();
    }
  });
});

describe("resolveAttachmentRelativePath", () => {
  it("resolves files inside the attachments directory, on disk or not yet written", () => {
    withSandbox(({ root, inside }) => {
      NodeFS.writeFileSync(NodePath.join(inside, "shot.png"), "png");
      const expected = NodePath.join(inside, "shot.png");
      expect(
        resolveAttachmentRelativePath({ attachmentsDir: root, relativePath: "thread-1/shot.png" }),
      ).toBe(expected);
      expect(
        resolveAttachmentRelativePath({
          attachmentsDir: root,
          relativePath: "thread-1/pending.png",
        }),
      ).toBe(NodePath.join(inside, "pending.png"));
      expect(resolveAttachmentRelativePath({ attachmentsDir: root, relativePath: "" })).toBeNull();
      expect(resolveAttachmentRelativePath({ attachmentsDir: root, relativePath: "." })).toBeNull();
    });
  });

  it("refuses a sibling directory sharing the root's name prefix", () => {
    withSandbox(({ root, outside }) => {
      const resolved = resolveAttachmentRelativePath({
        attachmentsDir: root,
        relativePath: `../${NodePath.basename(outside)}/secret.txt`,
      });
      expect(resolved).toBeNull();
      expect(resolved).not.toBe(NodePath.join(outside, "secret.txt"));
    });
  });

  it("resolves under a missing root and returns null when the root is a file", () => {
    withSandbox(({ root, secret }) => {
      const missing = NodePath.join(root, "missing", "deeper");
      expect(
        resolveAttachmentRelativePath({ attachmentsDir: missing, relativePath: "a/b.png" }),
      ).toBe(NodePath.join(missing, "a", "b.png"));
      expect(
        resolveAttachmentRelativePath({ attachmentsDir: secret, relativePath: "a.png" }),
      ).toBeNull();
      const dangling = NodePath.join(root, "dangling");
      link(missing, dangling, dirLinkType);
      expect(
        resolveAttachmentRelativePath({ attachmentsDir: dangling, relativePath: "a.png" }),
      ).toBeNull();
    });
  });

  it("allows a linked attachment root but rejects links escaping its physical directory", () => {
    withSandbox(({ root, outside, inside }) => {
      const attachmentsDir = NodePath.join(NodePath.dirname(root), "linked-attachments");
      link(root, attachmentsDir, dirLinkType);
      NodeFS.writeFileSync(NodePath.join(inside, "shot.png"), "png");
      link(outside, NodePath.join(inside, "escape"), dirLinkType);
      const resolve = (relativePath: string) =>
        resolveAttachmentRelativePath({ attachmentsDir, relativePath });
      expect(resolve("thread-1/shot.png")).toBe(
        NodePath.join(attachmentsDir, "thread-1", "shot.png"),
      );
      expect(resolve("thread-1/escape/secret.txt")).toBeNull();
      expect(resolve("thread-1/escape/pending.txt")).toBeNull();
    });
  });

  it("refuses directory links that lead outside the attachments directory", () => {
    withSandbox(({ root, outside, inside }) => {
      link(outside, NodePath.join(root, "thread-2"), dirLinkType);
      link(outside, NodePath.join(inside, "escape"), dirLinkType);
      const resolve = (relativePath: string) =>
        resolveAttachmentRelativePath({ attachmentsDir: root, relativePath });
      expect(resolve("thread-2")).toBeNull();
      expect(resolve("thread-2/secret.txt")).toBeNull();
      expect(resolve("thread-2/pending.txt")).toBeNull();
      expect(resolve("thread-1/escape/secret.txt")).toBeNull();
    });
  });

  it("refuses file links that lead outside the attachments directory", () => {
    withSandbox(({ root, secret }) => {
      const at = NodePath.join(root, "thread-1", "leak.png");
      try {
        link(secret, at, "file");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EPERM") return;
        throw error;
      }
      expect(
        resolveAttachmentRelativePath({ attachmentsDir: root, relativePath: "thread-1/leak.png" }),
      ).toBeNull();
    });
  });

  it("allows links whose target stays inside the attachments directory", () => {
    withSandbox(({ root, inside }) => {
      link(inside, NodePath.join(root, "thread-3"), dirLinkType);
      expect(
        resolveAttachmentRelativePath({ attachmentsDir: root, relativePath: "thread-3/shot.png" }),
      ).toBe(NodePath.join(root, "thread-3", "shot.png"));
    });
  });
});
