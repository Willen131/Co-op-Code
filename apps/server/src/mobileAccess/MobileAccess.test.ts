// @effect-diagnostics nodeBuiltinImport:off - Windows directory junctions exercise the native file-sharing boundary.
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { browseSharedFiles } from "./sharedFiles.ts";
import * as MobileAccess from "./MobileAccess.ts";

const configLayer = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return {
      ...config,
      mode: "desktop" as const,
      host: "127.0.0.1",
      desktopMobileAccess: true,
      desktopBootstrapSecret: "test-desktop-secret",
    };
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "coop-mobile-access-" })));

const layer = MobileAccess.layer.pipe(
  Layer.provide(configLayer),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({ listSessions: () => Effect.succeed([]) }),
  ),
  Layer.provide(
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() =>
        Effect.die("The idle phone service must never launch a process"),
      ),
    ),
  ),
  Layer.provide(NodeServices.layer),
);

it.effect("leaves Serve untouched at startup, while disabled, and when quitting", () =>
  Effect.gen(function* () {
    const mobile = yield* MobileAccess.MobileAccess;
    expect(yield* mobile.mapping).toBeNull();
    const status = yield* mobile.command({ action: "status" });
    expect(status).toEqual({
      autoClose: true,
      enabled: false,
      origin: null,
      status: "unchecked",
      mapped: false,
      devices: [],
      fileMode: "project",
      folders: [],
      project: null,
    });
    expect(yield* mobile.command({ action: "disable" })).toEqual(status);
    expect(yield* mobile.command({ action: "shutdown" })).toEqual(status);
  }).pipe(Effect.provide(layer)),
);

it.effect("applies desktop project and folder changes to each read", () =>
  Effect.gen(function* () {
    const mobile = yield* MobileAccess.MobileAccess;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const project = yield* fs.makeTempDirectoryScoped();
    const extra = path.resolve(yield* fs.makeTempDirectoryScoped());
    const state = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(path.join(project, "source.txt"), "source");
    yield* fs.writeFileString(path.join(project, ".env"), "test");
    expect((yield* mobile.fileAccess).roots).toEqual([]);
    yield* mobile.command({ action: "project", path: project });
    yield* mobile.command({ action: "addFolder", path: extra });
    expect((yield* mobile.fileAccess).roots).toEqual([project]);
    const access = yield* mobile.fileAccess;
    expect(
      (yield* browseSharedFiles(access, { action: "list", root: project }, state)).entries,
    ).toEqual([{ name: "source.txt", directory: false }]);
    expect(
      new TextDecoder().decode(
        (yield* browseSharedFiles(
          access,
          { action: "read", root: project, path: "source.txt" },
          state,
        )).bytes,
      ),
    ).toBe("source");
    yield* Effect.promise(() => NodeFSP.symlink(extra, path.join(project, "linked"), "junction"));
    yield* fs.writeFileString(path.join(extra, "private.txt"), "outside");
    for (const name of [
      "../source.txt",
      ".env",
      "file.key",
      "source.txt:stream",
      "linked/private.txt",
    ])
      expect(
        (yield* Effect.result(
          browseSharedFiles(access, { action: "read", root: project, path: name }, state),
        ))._tag,
      ).toBe("Failure");
    yield* mobile.command({ action: "fileMode", mode: "folders" });
    expect((yield* mobile.fileAccess).roots).toEqual([project, extra]);
    yield* mobile.command({ action: "removeFolder", path: extra });
    expect(
      (yield* Effect.result(
        browseSharedFiles(yield* mobile.fileAccess, { action: "list", root: extra }, state),
      ))._tag,
    ).toBe("Failure");
    yield* mobile.command({ action: "project", path: null });
    expect((yield* mobile.fileAccess).roots).toEqual([]);
  }).pipe(Effect.provide([layer, NodeServices.layer])),
);
