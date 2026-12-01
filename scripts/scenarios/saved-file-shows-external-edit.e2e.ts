/// <reference lib="dom" />
// The DOM lib types the functions this scenario runs in the page.
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { LOCAL_REPLAY_REPLY, runPromise, test, WEB } from "./coop.ts";

test(
  "A saved file shows a later external edit after its post-save read failed",
  WEB,
  async ({ coop, app, browser, screen }) => {
    // Logs each file RPC's outcome in order, so the test can wait for the read after the save.
    await browser.addInitScript(() => {
      const log: Array<string> = [];
      let failConfirmation = false;
      const tags = new Map<string, string>();
      const watched = new WeakSet<WebSocket>();
      Object.assign(window, { fileRpcLog: log });
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === "string") {
          const frame = JSON.parse(data);
          let changed = false;
          for (const message of [frame].flat()) {
            if (message?._tag !== "Request") continue;
            tags.set(String(message.id), message.tag);
            if (
              message.tag === "projects.writeFile" &&
              message.payload.contents === "saved draft"
            ) {
              failConfirmation = true;
            } else if (failConfirmation && message.tag === "projects.readFile") {
              // The real file service returns its normal missing-file error for this one read.
              message.payload.relativePath = "missing-confirmation.txt";
              failConfirmation = false;
              changed = true;
            }
          }
          if (changed) data = JSON.stringify(frame);
        }
        if (!watched.has(this)) {
          watched.add(this);
          this.addEventListener("message", (event) => {
            if (typeof event.data !== "string") return;
            for (const message of [JSON.parse(event.data)].flat()) {
              const tag = message?._tag === "Exit" ? tags.get(String(message.requestId)) : null;
              if (tag?.startsWith("projects.")) log.push(`${tag}:${message.exit._tag}`);
            }
          });
        }
        return send.call(this, data);
      };
    });
    const outcomes = () =>
      browser.evaluate(() =>
        (window as unknown as { fileRpcLog: string[] }).fileRpcLog
          .filter((entry) => /^projects\.(?:writeFile|readFile):/.test(entry))
          .join(" "),
      );
    // The file tree and editor render in shadow roots that locators do not reach.
    const openTreeRow = (path: string) =>
      browser.evaluate((path) => {
        for (const host of document.querySelectorAll("*")) {
          const row = host.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${path}"]`);
          if (row) {
            row.click();
            return true;
          }
        }
        return false;
      }, path);
    const editorText = () =>
      browser.evaluate(() => {
        for (const host of document.querySelectorAll("*")) {
          const content = host.shadowRoot?.querySelector("[data-content]");
          if (content) return content.textContent ?? "";
        }
        return null;
      });

    const project = await coop.project("demo", { "notes.txt": "before save" });
    const notes = `${project}/notes.txt`;
    const thread = await coop.thread({ project, title: "Notes", messages: ["first"] });
    await coop.open(thread);
    await expect(screen.getByText(LOCAL_REPLAY_REPLY, { exact: true })).toBeVisible();
    await screen.getByRole("button", "Toggle right panel").tap();
    await screen.getByText("Files").tap();
    await expect.poll(() => openTreeRow("notes.txt")).toBe(true);
    await expect.poll(editorText).toContain("before save");

    await browser.keyboard.press("ControlOrMeta+a");
    await browser.keyboard.type("saved draft");
    await expect.poll(outcomes).toContain("projects.writeFile:Success projects.readFile:Failure");

    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(notes, "external update")),
    );
    await screen.getByRole("button", "Refresh workspace files").tap();
    await expect.poll(outcomes).toContain("projects.readFile:Failure projects.readFile:Success");
    await app.screenshot("after-external-edit");
    await expect.poll(editorText).toContain("external update");
  },
);
