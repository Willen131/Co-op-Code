import { expect } from "e2e";

import { test, WEB } from "./coop.ts";

test(
  "Dismissing the local environment's legacy permission notice survives reload",
  WEB,
  async ({ coop, browser, screen }) => {
    await coop.project("permission-notice");
    await browser.route("**/api/auth/session", async (route) => {
      const response = await route.fetch();
      const session = await response.json<{ authenticated: boolean }>();
      await route.fulfill({
        status: response.status,
        json: session.authenticated ? { ...session, permissions: ["orchestration:read"] } : session,
      });
    });
    await coop.open();
    const notice = screen.getByText(/^Permissions have changed for /);
    await expect(notice).toBeVisible();
    await screen.getByRole("button", "Dismiss", { exact: true }).tap();
    await expect(notice).toBeHidden();
    await browser.reload();
    await expect(screen.getByRole("combobox", "Search threads")).toBeVisible();
    await expect(notice).toBeHidden();
  },
);
