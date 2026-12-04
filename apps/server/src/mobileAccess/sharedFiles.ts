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
      if (!input.root || !roots.includes(input.root)) return deny();
      const parts = input.path ? input.path.split("/") : [];
      if (!parts.every(safePart)) return deny();
      // Check each component before realpath can follow a junction to a network share.
      const absolute = NodePath.resolve(input.root, ...parts);
      let ancestor = NodePath.parse(absolute).root;
      for (const part of NodePath.relative(ancestor, absolute)
        .split(NodePath.sep)
        .filter(Boolean)) {
        ancestor = NodePath.join(ancestor, part);
        if ((await NodeFSP.lstat(ancestor)).isSymbolicLink()) return deny();
      }
      const root = await NodeFSP.realpath(input.root);
      if (NodePath.relative(root, NodePath.resolve(input.root)) !== "") return deny();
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
      if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(maxBytes)) return deny();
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
          opened.size > BigInt(maxBytes)
        )
          return deny();
        const bytes = new Uint8Array(Number(opened.size));
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        await verify();
        const after = await NodeFSP.lstat(candidate, { bigint: true });
        if (after.dev !== opened.dev || after.ino !== opened.ino || after.nlink !== 1n)
          return deny();
        return { bytes: bytes.subarray(0, offset) };
      } finally {
        await handle.close();
      }
    },
    catch: () => new SharedFileUnavailable(),
  });
});
