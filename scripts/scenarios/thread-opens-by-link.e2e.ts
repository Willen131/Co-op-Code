import { expect } from "e2e";

import { test, WEB } from "./coop.ts";

test(
  "A seeded thread opens by its link and shows its history",
  WEB,
  async ({ coop, app, screen }) => {
    const project = await coop.project("demo");
    const thread = await coop.thread({
      project,
      title: "Earlier work",
      messages: ["first", "second"],
    });
    await coop.open(thread);

    await expect(screen.getByText("second fixture turn complete", { exact: false })).toBeVisible();
    await app.screenshot("thread");
  },
);
