// @effect-diagnostics-next-line nodeBuiltinImport:off -- Windows directory junctions require the Node symlink type parameter.
import * as NodeFSP from "node:fs/promises";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

const { startDrag, getFileIcon } = vi.hoisted(() => ({
  startDrag: vi.fn(),
  getFileIcon: vi.fn(async () => "file-icon"),
}));
vi.mock("electron", () => ({ app: { getFileIcon } }));

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { startFileDrag } from "./fileDrag.ts";

it.effect("only drags safe local regular files outside internal state from the host window", () =>
  Effect.gen(function* () {
    startDrag.mockClear();
    getFileIcon.mockClear();
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const rootDir = yield* fs.makeTempDirectoryScoped();
    const stateDir = path.join(rootDir, "state");
    const workspaceDir = path.join(rootDir, "workspace");
    const secretsDir = path.join(stateDir, "secrets");
    const attachmentsDir = path.join(stateDir, "attachments");
    const artifactsDir = path.join(stateDir, "browser-artifacts");
    yield* fs.makeDirectory(secretsDir, { recursive: true });
    yield* fs.makeDirectory(attachmentsDir, { recursive: true });
    yield* fs.makeDirectory(artifactsDir, { recursive: true });
    yield* fs.makeDirectory(workspaceDir, { recursive: true });
    const filePath = path.join(workspaceDir, "file with spaces.txt");
    const secretPath = path.join(secretsDir, "token.json");
    const attachmentPath = path.join(attachmentsDir, "clip.png");
    const artifactPath = path.join(artifactsDir, "shot.png");
    const junctionToSecrets = path.join(workspaceDir, "linked-secrets");
    yield* fs.writeFileString(filePath, "file");
    yield* fs.writeFileString(secretPath, "secret");
    yield* fs.writeFileString(attachmentPath, "png");
    yield* fs.writeFileString(artifactPath, "png");
    yield* fs.writeFileString(path.join(stateDir, "environment-id"), "host\n");
    yield* Effect.promise(() => NodeFSP.symlink(secretsDir, junctionToSecrets, "junction"));
    const run = (environmentId: string, target: string, platform = "darwin", sender = 1) =>
      startFileDrag.handler({ environmentId, path: target }, { sender: { id: sender } }).pipe(
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
          path,
          stateDir,
          platform,
        } as DesktopEnvironment.DesktopEnvironment["Service"]),
        Effect.provideService(ElectronWindow.ElectronWindow, {
          main: Effect.succeedSome({ webContents: { id: 1, startDrag } }),
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
      );
    assert.isFalse(yield* run("remote", filePath));
    assert.isFalse(yield* run("host", "relative.txt"));
    assert.isFalse(yield* run("host", `${filePath}:12`));
    assert.isFalse(yield* run("host", filePath, "linux"));
    assert.isFalse(yield* run("host", filePath, "darwin", 2));
    assert.isFalse(yield* run("host", "\\\\attacker\\share\\file.txt", "win32"));
    assert.isFalse(yield* run("host", "//attacker/share/file.txt", "win32"));
    assert.isFalse(yield* run("host", workspaceDir));
    assert.isFalse(yield* run("host", path.join(stateDir, "environment-id")));
    assert.isFalse(yield* run("host", secretPath));
    assert.isFalse(yield* run("host", path.join(junctionToSecrets, "token.json")));
    assert.strictEqual(getFileIcon.mock.calls.length, 0);
    assert.strictEqual(startDrag.mock.calls.length, 0);

    const realFilePath = yield* fs.realPath(filePath);
    const realAttachmentPath = yield* fs.realPath(attachmentPath);
    const realArtifactPath = yield* fs.realPath(artifactPath);
    assert.isTrue(yield* run("host", filePath));
    assert.isTrue(yield* run("host", filePath, "win32"));
    assert.isTrue(yield* run("host", attachmentPath));
    assert.isTrue(yield* run("host", artifactPath));
    assert.deepEqual(startDrag.mock.calls, [
      [{ file: realFilePath, icon: "file-icon" }],
      [{ file: realFilePath, icon: "file-icon" }],
      [{ file: realAttachmentPath, icon: "file-icon" }],
      [{ file: realArtifactPath, icon: "file-icon" }],
    ]);
    yield* fs.remove(path.join(stateDir, "environment-id"));
    assert.isFalse(yield* run("host", filePath));
    assert.strictEqual(startDrag.mock.calls.length, 4);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
