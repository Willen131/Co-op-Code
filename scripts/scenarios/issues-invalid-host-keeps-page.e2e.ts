import { expect } from "e2e";

import { test, WEB } from "./coop.ts";

test("An invalid host filter keeps the Issues page open", WEB, async ({ coop, app, browser }) => {
  await coop.project("demo");
  await coop.open("/issues?host=true");

  await app.screenshot("issues-invalid-host");
  await expect(browser.locator("h1")).toHaveText("Issues");
});
