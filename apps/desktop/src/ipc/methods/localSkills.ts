import * as HostProcess from "@coop-code/shared/HostProcess";
import { msg } from "gt-i18n";
import { m } from "../../i18n/messages.ts";
import { createSkillManager } from "./localSkillFiles.ts";
import { ManageLocalSkillsRequest, ManageLocalSkillsResult } from "@coop-code/contracts";

import { BrowserWindow, dialog, shell, webContents } from "electron";
import * as Effect from "effect/Effect";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { getHostEnvironmentId } from "./localEnvironment.ts";

let localSkillManager: ReturnType<typeof createSkillManager> | undefined;

export const manageSkills = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.MANAGE_LOCAL_SKILLS_CHANNEL,
  payload: ManageLocalSkillsRequest,
  result: ManageLocalSkillsResult,
  handler: Effect.fn("desktop.ipc.manageLocalSkills")(function* (request, event) {
    const hostEnvironmentId = yield* getHostEnvironmentId.handler(undefined);
    if (!hostEnvironmentId || request.environmentId !== hostEnvironmentId) return null;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    localSkillManager ??= createSkillManager({
      home: yield* HostProcess.HomeDirectory,
      stateDir: environment.stateDir,
      trash: (file) => shell.trashItem(file),
      reveal: (file) => {
        shell.showItemInFolder(file);
      },
      confirm: async (owner, skill, file) => {
        const options = {
          type: "warning" as const,
          buttons: [m(msg("Cancel")), m(msg("Move to Trash"))],
          defaultId: 0,
          cancelId: 0,
          title: m(msg("Delete skill")),
          message: m(msg("Delete {name}?"), { name: skill.name }),
          detail:
            m(msg("Other agents using this skill file will also be affected.")) + "\n\n" + file,
        };
        const result = owner
          ? await dialog.showMessageBox(owner, options)
          : await dialog.showMessageBox(options);
        return result.response === 1;
      },
    });
    const senderContents =
      event?.sender?.id !== undefined ? webContents.fromId(event.sender.id) : undefined;
    const ownerWindow = senderContents
      ? (BrowserWindow.fromWebContents(senderContents) ?? undefined)
      : undefined;
    return yield* Effect.promise(() => localSkillManager!(request, ownerWindow));
  }),
});
