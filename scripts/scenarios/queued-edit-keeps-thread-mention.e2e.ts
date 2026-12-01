import { expect } from "e2e";

import { COOP_CODE_HOME } from "../e2e.config.ts";
import { makeState, runPromise, WEB } from "./coop.ts";
import { replayTest } from "./replay-fixture.ts";

const test = replayTest("approval");

test(
  "An unsaved queued edit keeps its thread mention when the queued run starts",
  WEB,
  async ({ coop, replayThread, app, screen }) => {
    const project = await coop.project("demo");
    await coop.thread({ project, title: "Release notes", messages: ["Draft the notes"] });
    const thread = await replayThread(project, "Waiting work", "Change the file");
    const { cli } = makeState(COOP_CODE_HOME);
    await runPromise(cli(["thread", "send", thread.threadId, "Queued message"]));
    await coop.open(thread);

    await screen.getByRole("button", "Edit queued message").tap();
    const composer = screen.getByRole("textbox");
    await composer.press("End");
    await composer.pressSequentially(" @Release");
    await screen.getByRole("option", "Release notes", { exact: false }).tap();
    await expect(composer).toContainText("Release notes");

    await screen.getByRole("button", "Allow once", { exact: true }).tap();
    await expect(screen.getByText("was kept in the composer", { exact: false })).toBeVisible();
    await expect(screen.getByRole("button", "Cancel editing queued message")).not.toBeVisible();
    await app.screenshot("recovered-edit");
    await expect(composer).toContainText("Release notes");
  },
);
