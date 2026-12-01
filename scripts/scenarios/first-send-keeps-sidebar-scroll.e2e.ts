import { expect } from "e2e";

import { WEB } from "./coop.ts";
import { replayTest } from "./replay-fixture.ts";

const test = replayTest("working");

test(
  "Sending a new thread's first message leaves the sidebar where it was",
  WEB,
  async ({ coop, app, browser, screen }) => {
    const project = await coop.project("demo");
    for (let index = 1; index <= 12; index += 1) {
      await coop.thread({ project, title: `Earlier work ${index}`, messages: ["first"] });
    }
    // Short enough that the Working shelf, below the listed threads, starts out of view.
    await browser.setViewport({ width: 1280, height: 520 });
    await coop.open();
    await expect(screen.getByRole("button", "Earlier work 12", { exact: false })).toBeVisible();
    const sidebarScrollTop = () =>
      browser.evaluate(
        () =>
          document.querySelector("[data-sidebar-row]")?.closest("[data-slot=scroll-area-viewport]")
            ?.scrollTop ?? -1,
      );
    expect(await sidebarScrollTop()).toBe(0);

    const composer = screen.getByRole("textbox");
    const stop = screen.getByRole("button", "Stop generation");
    const workingRow = screen.getByRole("button", "Give me a short tour, Working", {
      exact: false,
    });
    await composer.fill("Give me a short tour");
    await composer.press("Enter");
    await expect(stop).toBeVisible();
    await expect(workingRow).toBeAttached();
    await app.screenshot("after-first-send");

    expect(await sidebarScrollTop()).toBe(0);
    await stop.tap();
    await expect(stop).toBeHidden();
  },
);
