// @effect-diagnostics nodeBuiltinImport:off -- The scenario stages a local ACP executable and its release gate.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { expect } from "e2e";

import { COOP_CODE_HOME } from "../e2e.config.ts";
import { makeState, runPromise, test, WEB } from "./coop.ts";

const FILE = "location-proof.ts";
test(
  "A running ACP edit names the file a location-only tool_call_update reports",
  WEB,
  async ({ coop, app, screen }) => {
    const project = await coop.project("demo", { [`src/${FILE}`]: "export {};\n" });
    const script = NodePath.join(import.meta.dirname, "../fixtures/held-acp-agent.mjs");
    const gate = NodePath.join(project, "release-edit");
    const settingsPath = NodePath.join(COOP_CODE_HOME, "userdata/settings.json");
    const originalSettings = await NodeFSP.readFile(settingsPath, "utf8");
    const settings = JSON.parse(originalSettings);
    settings.providerInstances["location-agent"] = {
      driver: "acpRegistry",
      displayName: "Location Agent",
      enabled: true,
      config: {
        source: "local",
        commandPath: process.execPath,
        commandArgs: [script, NodePath.join(project, "src", FILE), gate],
      },
    };
    try {
      await NodeFSP.writeFile(settingsPath, JSON.stringify(settings));
      const { cli } = makeState(COOP_CODE_HOME);
      // The watcher reloads settings asynchronously. Retry only before a thread was created.
      let threadId: string | undefined;
      for (let attempt = 0; attempt < 8 && threadId === undefined; attempt++) {
        const started = await runPromise(
          cli(
            [
              "thread",
              "start",
              project,
              "Edit the proof file.",
              "--title",
              "Location-only update",
              "--provider",
              "location-agent",
              "--model",
              "default",
              "--json",
            ],
            [0, 1],
          ),
        );
        if (!started.stdout.includes("threadId")) continue;
        threadId = (JSON.parse(started.stdout) as { threadId: string }).threadId;
      }
      if (threadId === undefined) throw new Error("Could not start the location agent's turn.");

      await coop.open({ threadId });
      await screen.getByText("Working for", { exact: false }).first().waitFor({ timeout: 60_000 });
      try {
        await expect(screen.getByRole("button", /^demo\/src\/location-proof\.ts$/)).toBeVisible({
          timeout: 15_000,
        });
      } finally {
        await app.screenshot("running-edit-row");
      }
    } finally {
      try {
        await NodeFSP.writeFile(gate, "");
      } finally {
        await NodeFSP.writeFile(settingsPath, originalSettings);
      }
    }
  },
);
