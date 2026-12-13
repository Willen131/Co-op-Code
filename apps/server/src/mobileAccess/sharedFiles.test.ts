// @effect-diagnostics nodeBuiltinImport:off - Real temp dirs test realpath/lstat sandbox rules.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, ProjectId, type ProjectMutation } from "@coop-code/contracts";
import * as HostProcess from "@coop-code/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as MobileAccess from "./MobileAccess.ts";
import {
  browseSharedFiles,
  isAllowedMobileSharedTarget,
  isMobileProjectMutationAllowed,
  isSafeMobileEntryName,
} from "./sharedFiles.ts";

describe("mobileAccess sharedFiles sandbox helpers", () => {
  it("filters private and unsafe entry names with isSafeMobileEntryName", () => {
    expect(isSafeMobileEntryName("src")).toBe(true);
    expect(isSafeMobileEntryName("README.md")).toBe(true);
    expect(isSafeMobileEntryName("common.txt")).toBe(true);
    expect(isSafeMobileEntryName("clock.ts")).toBe(true);
    expect(isSafeMobileEntryName("conin.txt")).toBe(true);
    expect(isSafeMobileEntryName(".git")).toBe(false);
    expect(isSafeMobileEntryName(".env")).toBe(false);
    expect(isSafeMobileEntryName("AppData")).toBe(false);
    expect(isSafeMobileEntryName("secrets.json")).toBe(false);
    expect(isSafeMobileEntryName("id_rsa")).toBe(false);
    expect(isSafeMobileEntryName("server.key")).toBe(false);
    for (const device of [
      "CONIN$",
      "conin$.txt",
      "CONOUT$",
      "CLOCK$",
      "COM\u00b9",
      "COM\u00b2.log",
      "COM\u00b3",
      "LPT\u00b9",
      "LPT\u00b2",
      "LPT\u00b3.txt",
    ]) {
      expect(isSafeMobileEntryName(device)).toBe(false);
    }
  });

  it.live("enforces shared root boundaries in isMobileProjectMutationAllowed", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "coop-mobile-sec01-"))),
        (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const realRoot = yield* Effect.promise(() => NodeFSP.realpath(root));
      const sharedRoot = NodePath.join(realRoot, "shared");
      const sharedProject = NodePath.join(sharedRoot, "app");
      const sharedIcon = NodePath.join(sharedProject, "icon.png");
      const outsideProject = NodePath.join(realRoot, "private");
      const outsideIcon = NodePath.join(outsideProject, "secret.png");
      const stateDir = NodePath.join(realRoot, "state");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(sharedProject, { recursive: true });
        await NodeFSP.mkdir(outsideProject, { recursive: true });
        await NodeFSP.mkdir(stateDir, { recursive: true });
        await NodeFSP.writeFile(sharedIcon, "png");
        await NodeFSP.writeFile(outsideIcon, "png");
      });

      const envLayer = Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(HostProcess.HomeDirectory, realRoot),
        ServerConfig.layerTest(realRoot, stateDir).pipe(Layer.provide(NodeServices.layer)),
        Layer.mock(MobileAccess.MobileAccess)({
          fileAccess: Effect.succeed({ mode: "folders" as const, roots: [sharedRoot] }),
        }),
      );

      const sharedId = ProjectId.make("proj-shared");
      const outsideId = ProjectId.make("proj-outside");
      const getProjectById = (id: ProjectId) =>
        Effect.succeed(
          id === sharedId
            ? Option.some({ workspaceRoot: sharedProject })
            : id === outsideId
              ? Option.some({ workspaceRoot: outsideProject })
              : Option.none(),
        );
      const check = (mutation: ProjectMutation) =>
        isMobileProjectMutationAllowed(mutation, getProjectById).pipe(Effect.provide(envLayer));

      expect(
        yield* isAllowedMobileSharedTarget(sharedProject, "directory").pipe(
          Effect.provide(envLayer),
        ),
      ).toBe(true);
      expect(
        yield* isAllowedMobileSharedTarget(outsideProject, "directory").pipe(
          Effect.provide(envLayer),
        ),
      ).toBe(false);

      expect(
        yield* check({
          type: "project.create",
          commandId: CommandId.make("cmd-1"),
          projectId: sharedId,
          title: "Shared",
          workspaceRoot: sharedProject,
        }),
      ).toBe(true);
      expect(
        yield* check({
          type: "project.create",
          commandId: CommandId.make("cmd-2"),
          projectId: outsideId,
          title: "Outside",
          workspaceRoot: outsideProject,
        }),
      ).toBe(false);
      expect(
        yield* check({
          type: "project.update",
          commandId: CommandId.make("cmd-3"),
          projectId: sharedId,
          faviconPath: sharedIcon,
        }),
      ).toBe(true);
      expect(
        yield* check({
          type: "project.update",
          commandId: CommandId.make("cmd-4"),
          projectId: sharedId,
          faviconPath: outsideIcon,
        }),
      ).toBe(false);
      expect(
        yield* check({
          type: "project.update",
          commandId: CommandId.make("cmd-5"),
          projectId: sharedId,
          workspaceRoot: outsideProject,
        }),
      ).toBe(false);
      expect(
        yield* check({
          type: "project.update",
          commandId: CommandId.make("cmd-5b"),
          projectId: outsideId,
          title: "Hijacked",
        }),
      ).toBe(false);
      expect(
        yield* check({
          type: "project.update",
          commandId: CommandId.make("cmd-5c"),
          projectId: outsideId,
          workspaceRoot: sharedProject,
        }),
      ).toBe(false);
      expect(
        yield* check({
          type: "project.update",
          commandId: CommandId.make("cmd-5d"),
          projectId: ProjectId.make("proj-missing"),
          title: "Missing",
        }),
      ).toBe(false);
      expect(
        yield* check({
          type: "project.delete",
          commandId: CommandId.make("cmd-6"),
          projectId: sharedId,
        }),
      ).toBe(true);
      expect(
        yield* check({
          type: "project.delete",
          commandId: CommandId.make("cmd-7"),
          projectId: outsideId,
        }),
      ).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.live("lists via opendir with private filtering and verifies stat identity", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "coop-mobile-sec06-"))),
        (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const realRoot = yield* Effect.promise(() => NodeFSP.realpath(root));
      const sharedRoot = NodePath.join(realRoot, "shared");
      const subDir = NodePath.join(sharedRoot, "sub");
      const hiddenDir = NodePath.join(sharedRoot, ".secret");
      const stateDir = NodePath.join(sharedRoot, "state");
      const regularFile = NodePath.join(sharedRoot, "notes.txt");
      const linkedFile = NodePath.join(sharedRoot, "linked.txt");
      const linkedAlias = NodePath.join(realRoot, "linked-alias.txt");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(subDir, { recursive: true });
        await NodeFSP.mkdir(hiddenDir, { recursive: true });
        await NodeFSP.mkdir(stateDir, { recursive: true });
        await NodeFSP.writeFile(regularFile, "hello");
        await NodeFSP.writeFile(linkedFile, "shared");
        await NodeFSP.link(linkedFile, linkedAlias);
      });

      const access = { mode: "folders" as const, roots: [sharedRoot] };
      const listed = yield* browseSharedFiles(
        access,
        { action: "list", root: sharedRoot },
        stateDir,
      );
      expect(listed.entries).toEqual([
        { name: "sub", directory: true },
        { name: "linked.txt", directory: false },
        { name: "notes.txt", directory: false },
      ]);

      const statted = yield* browseSharedFiles(
        access,
        { action: "stat", root: sharedRoot, path: "notes.txt" },
        stateDir,
      );
      expect(statted.size).toBe(5);
      expect(statted.revision).toEqual(expect.any(String));

      const hardLinkedStat = yield* browseSharedFiles(
        access,
        { action: "stat", root: sharedRoot, path: "linked.txt" },
        stateDir,
      ).pipe(Effect.flip);
      expect(hardLinkedStat._tag).toBe("SharedFileUnavailable");
    }).pipe(Effect.scoped),
  );

  it.live("tolerates a missing stateDir and blocks case-mismatched internal directories", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "coop-mobile-sec07-"))),
        (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const realRoot = yield* Effect.promise(() => NodeFSP.realpath(root));
      const sharedRoot = NodePath.join(realRoot, "shared");
      const missingStateDir = NodePath.join(realRoot, "not-created-yet", "nested", "state");
      const internalDir = NodePath.join(sharedRoot, "AppState");
      const internalFile = NodePath.join(internalDir, "token.txt");
      const visibleFile = NodePath.join(sharedRoot, "hello.txt");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(internalDir, { recursive: true });
        await NodeFSP.writeFile(internalFile, "secret-state-token");
        await NodeFSP.writeFile(visibleFile, "hello");
      });

      const access = { mode: "folders" as const, roots: [sharedRoot] };
      const listedWithMissingState = yield* browseSharedFiles(
        access,
        { action: "list", root: sharedRoot },
        missingStateDir,
      );
      expect(listedWithMissingState.entries).toEqual([
        { name: "AppState", directory: true },
        { name: "hello.txt", directory: false },
      ]);

      const platform = yield* HostProcess.Platform;
      const mismatchedStateDir =
        platform === "win32"
          ? NodePath.join(
              sharedRoot.replace(/^[A-Z]:/u, (drive) => drive.toLowerCase()),
              "APPSTATE",
            )
          : internalDir;
      if (platform === "win32") {
        expect(mismatchedStateDir).not.toBe(internalDir);
      }

      const listedWithInternal = yield* browseSharedFiles(
        access,
        { action: "list", root: sharedRoot },
        mismatchedStateDir,
      );
      expect(listedWithInternal.entries).toEqual([{ name: "hello.txt", directory: false }]);

      const blockedRead = yield* browseSharedFiles(
        access,
        { action: "read", root: sharedRoot, path: "AppState/token.txt" },
        mismatchedStateDir,
      ).pipe(Effect.flip);
      expect(blockedRead._tag).toBe("SharedFileUnavailable");

      const blockedLocate = yield* browseSharedFiles(
        access,
        { action: "locate", path: internalFile },
        mismatchedStateDir,
      ).pipe(Effect.flip);
      expect(blockedLocate._tag).toBe("SharedFileUnavailable");
    }).pipe(Effect.scoped),
  );
});
