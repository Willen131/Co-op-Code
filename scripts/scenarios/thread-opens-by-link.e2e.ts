import { expect } from "e2e";

import { LOCAL_REPLAY_REPLY, test, WEB } from "./coop.ts";

test(
  "A seeded thread opens by its link and shows its history",
  WEB,
  async ({ coop, app, screen }) => {
    const project = await coop.project("demo");
    const thread = await coop.thread({
      project,
      title: "Earlier work",
      messages: ["First CLI note", "Second CLI note"],
    });
    await coop.open(thread);

    await expect(screen.getByText("First CLI note", { exact: true })).toBeVisible();
    await expect(screen.getByText("Second CLI note", { exact: true })).toBeVisible();
    const replies = screen.getByText(LOCAL_REPLAY_REPLY, { exact: true });
    await expect(replies).toHaveCount(2);
    await expect(replies.first()).toBeVisible();
    await expect(replies.nth(1)).toBeVisible();
    await app.screenshot("thread");
  },
);
