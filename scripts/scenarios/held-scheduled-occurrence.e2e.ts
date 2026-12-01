import { expect } from "e2e";

import { WEB } from "./coop.ts";
import { replayTest } from "./replay-fixture.ts";

const test = replayTest("approval");

test(
  "A recurring task reports when its queued occurrence is held",
  WEB,
  async ({ coop, replayThread, app, screen }) => {
    const project = await coop.project("scheduled-hold");
    await coop.thread({ project, title: "Earlier work", messages: ["Start"] });
    const thread = await replayThread(project, "Waiting scheduled thread", "Ask a question");

    await coop.open("/settings/scheduled-tasks");
    await screen.getByRole("button", "New task").tap();
    await screen.getByRole("textbox", "Name").fill("Held recurring task");
    await screen.getByRole("combobox", "Destination").tap();
    await screen.getByRole("option", "One thread, continuing the conversation").tap();
    await screen.getByRole("combobox", "Destination thread").tap();
    await screen.getByRole("option", "Waiting scheduled thread").tap();
    await screen.getByRole("textbox", "Prompt").fill("Scheduled check prompt");
    await screen.getByRole("button", "Every interval").tap();
    await screen.getByRole("spinbutton", "Run every").fill("1");
    await screen.getByRole("button", "Create task").tap();

    await coop.open(thread);
    await screen.getByRole("button", "Allow once", { exact: true }).waitFor();
    await screen
      .getByRole("button", "Automation Held recurring task")
      .waitFor({ timeout: 100_000 });
    // Stopping the active turn holds the queued scheduled occurrence.
    await screen.getByRole("button", "Stop generation").tap();
    await screen.getByRole("button", "Resume thread").waitFor();
    await screen.getByRole("button", "Edit queued message").waitFor();

    await app.open("/settings/scheduled-tasks");
    await expect(
      screen.getByText(
        "A previous occurrence is held in the thread queue. Resume or remove it to run this task again.",
      ),
    ).toBeVisible({ timeout: 100_000 });
    await app.screenshot("held-scheduled-task");
  },
);
