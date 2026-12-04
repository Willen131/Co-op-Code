// @effect-diagnostics nodeBuiltinImport:off - File identity checks use native directory and file handles.
import * as NodeFSP from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import type { MobileFileMode, MobileFileRequest } from "@coop-code/contracts";

const privateName =
  /^(?:\.|AppData$|Library$|proc$|sys$|dev$|id_(?:rsa|ed25519|ecdsa|dsa)(?:$|\.)|credentials?(?:\.|$)|secrets?(?:\.|$)|(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$))|\.(?:key|pem|pfx|p12|kdbx|sqlite)(?:$|-)/iu;
const safePart = (part: string) =>
  !!part && !privateName.test(part) && !/[:\\/\0-\x1f~]|[. ]$/u.test(part);
const local = (name: string) => NodePath.isAbsolute(name) && !/^(?:\\\\|\/\/)/u.test(name);
const within = (root: string, file: string) => {
  const rel = NodePath.relative(root, file);
  return !NodePath.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + NodePath.sep);
};
class SharedFileUnavailable extends Schema.TaggedError<SharedFileUnavailable>()(
  "SharedFileUnavailable",
  {},
) {}
const deny = () => {
  throw new Error("Unavailable file");
};
const maxBytes = 16 * 1024 * 1024;

export const browseSharedFiles = Effect.fn("MobileAccess.browseSharedFiles")(function* (
  access: { mode: MobileFileMode; roots: readonly string[] },
  input: typeof MobileFileRequest.Type,
  stateDir: string,
) {
  return yield* Effect.tryPromise({
    try: async () => {
      const roots = access.roots.filter(local);
      if (input.action === "roots")
        return { entries: roots.map((name) => ({ name, directory: true })) };
      const sharedRoot =
        input.action === "locate"
          ? local(input.path) &&
            roots.filter((root) => within(root, input.path)).sort((a, b) => b.length - a.length)[0]
          : input.root;
      if (!sharedRoot || !roots.includes(sharedRoot)) return deny();
      const relative =
        input.action === "locate"
          ? NodePath.relative(sharedRoot, input.path).split(NodePath.sep).join("/")
          : input.path;
      const parts = relative ? relative.split("/") : [];
      if (!parts.every(safePart)) return deny();
      // Check each component before realpath can follow a junction to a network share.
      const absolute = NodePath.resolve(sharedRoot, ...parts);
      let ancestor = NodePath.parse(absolute).root;
      for (const part of NodePath.relative(ancestor, absolute)
        .split(NodePath.sep)
        .filter(Boolean)) {
        ancestor = NodePath.join(ancestor, part);
        if ((await NodeFSP.lstat(ancestor)).isSymbolicLink()) return deny();
      }
      const root = await NodeFSP.realpath(sharedRoot);
      if (NodePath.relative(root, NodePath.resolve(sharedRoot)) !== "") return deny();
      const candidate = NodePath.join(root, ...parts);
      const internal = await NodeFSP.realpath(stateDir);
      const verify = async () => {
        const real = await NodeFSP.realpath(candidate);
        if (
          !local(real) ||
          NodePath.relative(real, candidate) !== "" ||
          !within(root, real) ||
          within(internal, real) ||
          real
            .slice((access.mode === "global" ? NodePath.parse(real).root : root).length)
            .split(NodePath.sep)
            .filter(Boolean)
            .some((part) => !safePart(part))
        )
          return deny();
      };
      await verify();
      if (input.action === "locate") {
        const stat = await NodeFSP.lstat(candidate);
        if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1)) return deny();
        await verify();
        return {
          location: { root: sharedRoot, path: parts.join("/"), directory: stat.isDirectory() },
        };
      }
      if (input.action === "list") {
        const children = await NodeFSP.readdir(candidate, { withFileTypes: true });
        const entries = children
          .filter(
            (entry) =>
              safePart(entry.name) &&
              !within(internal, NodePath.join(candidate, entry.name)) &&
              (entry.isDirectory() || entry.isFile()),
          )
          .map((entry) => ({ name: entry.name, directory: entry.isDirectory() }))
          .sort(
            (a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name),
          );
        await verify();
        return { entries };
      }
      const before = await NodeFSP.lstat(candidate, { bigint: true });
      if (
        !before.isFile() ||
        before.nlink !== 1n ||
        (input.action === "read" && before.size > BigInt(maxBytes))
      )
        return deny();
      const handle = await NodeFSP.open(
        candidate,
        NodeFS.constants.O_RDONLY |
          (NodeFS.constants.O_NOFOLLOW ?? 0) |
          (NodeFS.constants.O_NONBLOCK ?? 0),
      );
      try {
        const opened = await handle.stat({ bigint: true });
        if (
          !opened.isFile() ||
          opened.dev !== before.dev ||
          opened.ino !== before.ino ||
          opened.nlink !== 1n ||
          opened.size > BigInt(Number.MAX_SAFE_INTEGER) ||
          (input.action === "read" && opened.size > BigInt(maxBytes))
        )
          return deny();
        const size = Number(opened.size);
        const revision = [opened.dev, opened.ino, opened.size, opened.ctimeNs, opened.mtimeNs].join(
          ".",
        );
        await verify();
        if (input.action === "stat") return { size, revision };
        const start = input.action === "chunk" ? input.offset : 0;
        if (input.action === "chunk" && (input.revision !== revision || start > size))
          return deny();
        const bytes = new Uint8Array(
          input.action === "chunk" ? Math.min(input.length, size - start) : size,
        );
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(
            bytes,
            offset,
            bytes.length - offset,
            start + offset,
          );
          if (!bytesRead) break;
          offset += bytesRead;
        }
        await verify();
        const after = await NodeFSP.lstat(candidate, { bigint: true });
        if (
          after.dev !== opened.dev ||
          after.ino !== opened.ino ||
          after.nlink !== 1n ||
          after.ctimeNs !== opened.ctimeNs ||
          offset !== bytes.length
        )
          return deny();
        return { bytes: bytes.subarray(0, offset) };
      } finally {
        await handle.close();
      }
    },
    catch: () => new SharedFileUnavailable(),
  });
});
