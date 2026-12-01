import { expect } from "e2e";

import { WEB } from "./coop.ts";
import { replayTest } from "./replay-fixture.ts";

const test = replayTest("command-output");

test(
  "An expanded command shows the JSON line it printed, keys and all",
  WEB,
  async ({ coop, replayThread, app, screen }) => {
    const project = await coop.project("demo");
    const thread = await replayThread(project, "JSON output", "Print the JSON");
    await coop.open(thread);

    await expect(screen.getByText("The command printed one JSON line.")).toBeVisible();
    await screen.getByRole("button", "Worked for", { exact: false }).tap();
    await screen.getByRole("button", "node -e", { exact: false }).first().tap();
    await expect(
      screen.getByText('{"stdout":"hello","stderr":"","interrupted":false,"requestId":"keep-me"}', {
        exact: false,
      }),
    ).toBeVisible();
    await app.screenshot("expanded");
  },
);
