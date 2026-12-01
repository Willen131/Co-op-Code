import { expect } from "e2e";

import { WINDOWS } from "../e2e.config.ts";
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
  "Ctrl+click on a terminal file URI opens the exact file it names, even one ending like a position",
  WEB,
  async ({ coop, app, browser, screen }) => {
    const dir = WINDOWS ? "build 2026" : "build:2026";
    const numeric = WINDOWS ? "numeric #12.txt" : "numeric.txt:12";
    const links: ReadonlyArray<{ file: string; hash?: string; flag?: string; suffix?: string }> = [
      { file: WINDOWS ? "report 12-64.txt" : "report.txt:12-64" },
      { file: WINDOWS ? "zero %0.txt" : "zero.txt:0" },
      { file: numeric, hash: "L5", ...(WINDOWS ? { flag: "--goto", suffix: ":5" } : {}) },
      { file: "position.txt", hash: "L5C3", flag: "--goto", suffix: ":5:3" },
      { file: dir, flag: "--new-window" },
    ];
    const files: Record<string, string> = { [`${dir}/keep.txt`]: "keep\n" };
    if (!WINDOWS) files["numeric.txt:12:1:1/keep.txt"] = "decoy\n";
    for (const [index, link] of links.entries()) {
      if (link.file !== dir) files[link.file] = link.file + "\n";
      files[`print-${index}.mjs`] = printTerminalRows(link);
    }
    const project = await coop.project("demo", files);
    const thread = await coop.thread({ project, title: "List", messages: ["List it"] });
    await coop.open(thread);

    await screen.getByRole("button", "Toggle terminal drawer").tap();
    const input = screen.getByRole("textbox", "Terminal input");
    await waitForShell(browser, input, project);
    for (const [index, link] of links.entries()) {
      await resetEditor();
      await input.focus();
      await browser.keyboard.type(`node print-${index}.mjs ${index}`);
      await browser.keyboard.press("Enter");
      await expect.poll(() => readFixtureText(`${project}/printed`)).toBe(String(index));
      await app.screenshot(`printed-${index}`);
      await clickTerminalLink(browser, (index % 2) * 40);
      await expect
        .poll(editorArgs)
        .toEqual([
          "--classic",
          ...(link.flag ? [link.flag] : []),
          (await fixturePath(project, link.file)) + (link.suffix ?? ""),
        ]);
    }
  },
);
