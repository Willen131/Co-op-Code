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
  isAllowedMobileSharedTarget,
  isMobileProjectMutationAllowed,
  isSafeMobileEntryName,
} from "./sharedFiles.ts";

describe("mobileAccess sharedFiles sandbox helpers", () => {
  it("filters private and unsafe entry names with isSafeMobileEntryName", () => {
    expect(isSafeMobileEntryName("src")).toBe(true);
    expect(isSafeMobileEntryName("README.md")).toBe(true);
    expect(isSafeMobileEntryName(".git")).toBe(false);
    expect(isSafeMobileEntryName(".env")).toBe(false);
    expect(isSafeMobileEntryName("AppData")).toBe(false);
    expect(isSafeMobileEntryName("secrets.json")).toBe(false);
    expect(isSafeMobileEntryName("id_rsa")).toBe(false);
    expect(isSafeMobileEntryName("server.key")).toBe(false);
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
});
