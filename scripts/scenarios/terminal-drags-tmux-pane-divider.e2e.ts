/// <reference lib="dom" />
// The DOM lib types the function this scenario runs in the page.
import { expect } from "e2e";

import { WINDOWS } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { waitForShell } from "./terminal-fixture.ts";
import { runPromise, test, WEB } from "./coop.ts";

test(
  "Dragging a tmux pane divider in the web terminal resizes the panes",
  WEB,
  async ({ coop, app, browser, screen }) => {
    const socket = "coop-scenario-divider-" + process.pid;
    // Quiet foreground commands keep login banners out of the divider scan line.
    const project = await coop.project("demo", {
      "panes.sh": `exec tmux -L ${socket} -f /dev/null new-session cat \\; set -g mouse on \\; set -g status off \\; split-window -h -l 30% cat\n`,
    });
    const tmux = (...args: string[]) =>
      runPromise(
        run(
          WINDOWS ? "wsl.exe" : "tmux",
          [...(WINDOWS ? ["--exec", "tmux"] : []), "-L", socket, ...args],
          { cwd: project, allowExit: [0, 1] },
        ),
      );
    const paneWidths = async () =>
      (await tmux("list-panes", "-F", "#{pane_width}")).stdout
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
    const thread = await coop.thread({ project, title: "Panes", messages: ["hello"] });
    await coop.open(thread);

    await screen.getByRole("button", "Toggle terminal drawer").tap();
    const terminal = screen.getByLabel("Terminal input");

    await waitForShell(browser, terminal, project);

    try {
      await terminal.focus();
      await browser.keyboard.type(WINDOWS ? "wsl.exe --exec sh ./panes.sh" : "sh ./panes.sh");
      await browser.keyboard.press("Enter");
      await expect.poll(async () => (await paneWidths()).length, { timeout: 15_000 }).toBe(2);
      const [leftWidth] = await paneWidths();

      // Find the divider tmux drew from the canvas pixels of an empty row, not from cell math.
      const findDivider = () =>
        browser.evaluate(() => {
          const input = document.querySelector('textarea[aria-label="Terminal input"]');
          const canvas = input?.parentElement?.querySelector("canvas");
          const context = canvas?.getContext("2d");
          if (!canvas || !context) return null;
          const bounds = canvas.getBoundingClientRect();
          const ratio = canvas.width / bounds.width;
          const row = Math.floor(canvas.height * 0.75);
          const pixels = context.getImageData(0, row, canvas.width, 1).data;
          const lit: number[] = [];
          for (let x = 0; x < canvas.width; x += 1) {
            const offset = x * 4;
            const difference =
              Math.abs(pixels[offset]! - pixels[0]!) +
              Math.abs(pixels[offset + 1]! - pixels[1]!) +
              Math.abs(pixels[offset + 2]! - pixels[2]!);
            if (difference > 90) lit.push(x);
          }
          const first = lit[0];
          const last = lit.at(-1);
          if (first === undefined || last === undefined || last - first > 4 * ratio) return null;
          return {
            x: bounds.left + (first + last + 1) / 2 / ratio,
            y: bounds.top + (row + 0.5) / ratio,
          };
        });
      await expect.poll(findDivider, { timeout: 10_000 }).not.toBeNull();
      const divider = (await findDivider())!;
      await app.screenshot("before-drag");

      await browser.mouse.move(divider.x, divider.y);
      await browser.mouse.down();
      for (let step = 1; step <= 8; step += 1) {
        await browser.mouse.move(divider.x - step * 10, divider.y);
      }
      await browser.mouse.up();

      await app.screenshot("after-drag");
      await expect
        .poll(async () => Number((await paneWidths())[0]), { timeout: 5_000 })
        .toBeLessThan(Number(leftWidth));
    } finally {
      await tmux("kill-server");
    }
  },
);
