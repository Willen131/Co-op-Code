import { expect } from "e2e";

import { WEB } from "./coop.ts";
import { replayTest } from "./replay-fixture.ts";

const test = replayTest("showcase");

test(
  "A replayed turn streams a reply, shows its tool calls, and finishes",
  WEB,
  async ({ coop, app, screen }) => {
    await coop.project("demo", { "src/math.ts": "export const sum = 1 + 1;\n" });
    await coop.open();

    await screen.getByRole("textbox").fill("Give me a short tour");
    await screen.getByRole("textbox").press("Enter");
    const stop = screen.getByRole("button", "Stop generation");
    await expect(
      screen.getByText("The project has a single math module", { exact: false }),
    ).toBeVisible();
    await expect(stop).toBeVisible();
    await expect(screen.getByText("This turn is a replay.", { exact: false })).not.toBeVisible();
    const waiting = screen.getByTestId("task-progress").getByText("Waiting for approval");
    await expect(waiting).toBeVisible();
    await app.screenshot("streaming");
    await screen.getByRole("button", "Allow once", { exact: true }).tap();

    await expect(screen.getByText("This turn is a replay.", { exact: false })).toBeVisible();
    await expect(stop).toBeHidden();
    await expect(waiting).toBeHidden();
    await expect(screen.getByText("Give me a short tour").first()).toBeVisible();
    await screen.getByRole("button", "Worked for", { exact: false }).tap();
    await screen.getByRole("button", "Ran 1 command and used 1 tool").tap();
    await expect(
      screen
        .getByRole("region", "Tool calls")
        .getByRole("button", "node --check src/math.ts")
        .first(),
    ).toBeVisible();
    await app.screenshot("finished");
  },
);
