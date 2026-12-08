import { isNetworkPath } from "@coop-code/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";
import { getHostEnvironmentId } from "./localEnvironment.ts";

const isWithinRoot = (path: Path.Path, candidate: string, root: string): boolean => {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
};

export const startFileDrag = makeIpcMethod({
  channel: IpcChannels.START_FILE_DRAG_CHANNEL,
  payload: Schema.Struct({ environmentId: Schema.String, path: Schema.String }),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.fileDrag.start")(function* (input, event) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform !== "darwin" && environment.platform !== "win32") return false;
    if (isNetworkPath(input.path) || !environment.path.isAbsolute(input.path)) return false;
    const hostEnvironmentId = yield* getHostEnvironmentId.handler(undefined);
    if (hostEnvironmentId === null || input.environmentId !== hostEnvironmentId) return false;
    const window = yield* (yield* ElectronWindow.ElectronWindow).main;
    if (Option.isNone(window) || event?.sender.id !== window.value.webContents.id) return false;
    const fs = yield* FileSystem.FileSystem;
    const realTarget = yield* fs.realPath(input.path).pipe(Effect.orElseSucceed(() => null));
    if (realTarget === null || isNetworkPath(realTarget)) return false;
    const targetInfo = yield* fs.stat(realTarget).pipe(Effect.orElseSucceed(() => null));
    if (targetInfo === null || targetInfo.type !== "File") return false;
    const realStateDir = yield* fs
      .realPath(environment.stateDir)
      .pipe(Effect.orElseSucceed(() => environment.path.resolve(environment.stateDir)));
    const attachmentsDir = environment.path.join(realStateDir, "attachments");
    const browserArtifactsDir = environment.path.join(realStateDir, "browser-artifacts");
    if (
      isWithinRoot(environment.path, realTarget, realStateDir) &&
      !isWithinRoot(environment.path, realTarget, attachmentsDir) &&
      !isWithinRoot(environment.path, realTarget, browserArtifactsDir)
    ) {
      return false;
    }
    return yield* Effect.promise(async () => {
      try {
        const icon = await Electron.app.getFileIcon(realTarget, { size: "normal" });
        window.value.webContents.startDrag({ file: realTarget, icon });
        return true;
      } catch {
        return false;
      }
    });
  }),
});
