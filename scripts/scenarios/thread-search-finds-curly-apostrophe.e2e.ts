import { expect } from "e2e";

import { LOCAL_REPLAY_REPLY, test, WEB } from "./coop.ts";

test(
  "Thread search finds a curly apostrophe next to a two-character Chinese word",
  WEB,
  async ({ coop, app, screen }) => {
    const project = await coop.project("demo");
    const thread = await coop.thread({ project, title: "Weekly notes", messages: ["Start"] });
    await coop.open(thread);

    // Search reads what the user wrote; messages the CLI sends count as an agent's.
    const composer = screen.getByRole("textbox");
    await composer.pressSequentially("部署 John’s service after migration");
    await composer.press("Enter");
    await expect(screen.getByText(LOCAL_REPLAY_REPLY, { exact: true }).nth(1)).toBeVisible();

    await screen.getByRole("combobox", "Search threads").fill("部署 John’s");
    await expect(screen.getByRole("listbox", "Thread search results")).toContainText(
      "John’s service",
    );
    await app.screenshot("search");
  },
);
