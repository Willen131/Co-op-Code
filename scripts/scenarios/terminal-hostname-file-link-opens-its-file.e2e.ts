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

test(
  "Ctrl+click on a GNU ls --hyperlink filename, whose file URI names this machine, opens that file",
  WEB,
  async ({ coop, app, browser, screen }) => {
    await resetEditor();
    const project = await coop.project("demo", {
      "one.txt": "hello\n",
      "print.mjs": printTerminalRows({ file: "one.txt", hostname: true }),
    });
    const thread = await coop.thread({ project, title: "List", messages: ["List it"] });
    await coop.open(thread);

    await screen.getByRole("button", "Toggle terminal drawer").tap();
    const input = screen.getByRole("textbox", "Terminal input");
    await waitForShell(browser, input, project);
    await browser.keyboard.type("node print.mjs");
    await browser.keyboard.press("Enter");
    await expect.poll(() => readFixtureText(`${project}/printed`)).toBe("ready");
    await browser.setViewport({ width: 1000, height: 700 });
    await app.screenshot("listed-and-resized");

    await clickTerminalLink(browser);
    await app.screenshot("after-ctrl-click");

    await expect
      .poll(editorArgs, { timeout: 15_000 })
      .toEqual(["--classic", await fixturePath(project, "one.txt")]);
  },
);
