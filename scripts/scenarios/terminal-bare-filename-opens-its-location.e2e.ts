import { expect } from "e2e";

import { test, WEB } from "./coop.ts";
import {
  clickTerminalLink,
  fixturePath,
  editorArgs,
  printTerminalRows,
  readFixtureText,
  resetEditor,
  waitForShell,
} from "./terminal-fixture.ts";

const DIAGNOSTIC = "main.c:1:25: error: 'missing' undeclared";

test(
  "Ctrl+click on a bare compiler filename in the terminal opens that file at its line and column",
  WEB,
  async ({ coop, app, browser, screen }) => {
    await resetEditor();
    const project = await coop.project("demo", {
      "main.c": "int main(void) { return missing; }\n",
      "print.mjs": printTerminalRows({ text: DIAGNOSTIC }),
    });
    const thread = await coop.thread({ project, title: "Build", messages: ["Build it"] });
    await coop.open(thread);

    await screen.getByRole("button", "Toggle terminal drawer").tap();
    const input = screen.getByRole("textbox", "Terminal input");
    await waitForShell(browser, input, project);
    await browser.keyboard.type("node print.mjs");
    await browser.keyboard.press("Enter");
    await expect.poll(() => readFixtureText(`${project}/printed`)).toBe("ready");
    await app.screenshot("diagnostic-printed");

    await clickTerminalLink(browser);
    await app.screenshot("after-ctrl-click");

    await expect
      .poll(editorArgs, { timeout: 15_000 })
      .toEqual(["--classic", "--goto", await fixturePath(project, "main.c:1:25")]);
  },
);
