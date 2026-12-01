import { expect } from "e2e";
import { COOP_CODE_HOME } from "../e2e.config.ts";
import { makeState, runPromise, test, WEB } from "./coop.ts";

test(
  "A new local browser redeems a link printed by the running server's CLI",
  WEB,
  async ({ app, browser, coop, screen }) => {
    await coop.project("CLI pairing verification");
    const { stdout } = await runPromise(makeState(COOP_CODE_HOME).cli(["pair"]));
    const href = /^Pairing URL: (\S+)/m.exec(stdout)?.[1];
    if (!href) throw new Error("CLI did not print a pairing URL");
    const url = new URL(href);
    await app.open(url.pathname + url.hash);
    await expect(browser).not.toHaveURL(/\/pair(?:[?#]|$)/);
    await expect(
      screen.getByText("CLI pairing verification", { exact: true }).first(),
    ).toBeVisible();
  },
);
