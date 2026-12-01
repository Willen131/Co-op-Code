/// <reference lib="dom" />
// The DOM lib types the function this scenario runs in the page.
import { expect } from "e2e";
import { test, WEB } from "./coop.ts";

test(
  "A terminal whose shell cannot start says why, also after its drawer reopens",
  WEB,
  async ({ coop, app, browser, screen }) => {
    const project = await coop.project("terminal-startup-failure");
    const thread = await coop.thread({ project, title: "Shell", messages: ["hello"] });
    await coop.open(thread);

    const toggle = screen.getByRole("button", "Toggle terminal drawer");
    const terminal = screen.getByLabel("Terminal input");
    // The canvas has no DOM text: select all and read what the terminal's copy hands over.
    const terminalText = async () => {
      await browser.evaluate(() => {
        delete document.body.dataset.terminalCopy;
        window.addEventListener(
          "copy",
          (event) => {
            document.body.dataset.terminalCopy = event.clipboardData?.getData("text/plain") ?? "";
          },
          { once: true },
        );
        return null;
      });
      await terminal.focus();
      await browser.keyboard.press("Control+Shift+A");
      await browser.keyboard.press("Control+Shift+C");
      return browser.evaluate(() => document.body.dataset.terminalCopy ?? "");
    };

    await expect(toggle).toBeVisible();
    await toggle.tap();
    await expect.poll(terminalText, { timeout: 15_000 }).toContain("Failed to spawn PTY process");
    await app.screenshot("startup-failure");

    await toggle.tap();
    await expect(terminal).toBeHidden();
    await toggle.tap();
    await expect.poll(terminalText, { timeout: 15_000 }).toContain("Failed to spawn PTY process");
    await app.screenshot("after-reopen");
  },
);
