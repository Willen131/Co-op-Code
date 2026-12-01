import { expect } from "e2e";

import { WEB } from "./coop.ts";
import { replayTest } from "./replay-fixture.ts";

interface Fault {
  readonly failConfigStreamWhileInterrupted: () => boolean;
  readonly resubscribed: () => boolean;
}

const test = replayTest("command-output");

test(
  "The app reconnects after its config stream fails while interrupted",
  WEB,
  async ({ coop, replayThread, app, screen, browser }) => {
    const project = await coop.project("demo");
    const thread = await replayThread(project, "Earlier work", "Print the JSON");
    // Injected fault: the page hands the app one server frame that ends the config
    // subscription with a typed failure and an interruption in the same cause.
    await browser.addInitScript(() => {
      let deliver: (() => void) | null = null;
      let failedSocket: WebSocket | undefined;
      let resubscribed = false;
      const subscribed = new WeakSet<WebSocket>();
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        override send(data: Parameters<WebSocket["send"]>[0]) {
          if (
            !subscribed.has(this) &&
            typeof data === "string" &&
            data.includes('"subscribeServerConfig"')
          ) {
            const request = [JSON.parse(data)]
              .flat()
              .find((frame) => frame._tag === "Request" && frame.tag === "subscribeServerConfig");
            if (request) {
              subscribed.add(this);
              if (failedSocket && this !== failedSocket) resubscribed = true;
              deliver = () => {
                failedSocket = this;
                this.dispatchEvent(
                  new MessageEvent("message", {
                    data: JSON.stringify({
                      _tag: "Exit",
                      requestId: request.id,
                      exit: {
                        _tag: "Failure",
                        cause: [
                          {
                            _tag: "Fail",
                            error: {
                              _tag: "KeybindingsConfigParseError",
                              configPath: "/demo/keybindings.json",
                              detail: "Injected failure.",
                            },
                          },
                          { _tag: "Interrupt", fiberId: 1 },
                        ],
                      },
                    }),
                  }),
                );
              };
            }
          }
          super.send(data);
        }
      };
      (window as unknown as { __fault: Fault }).__fault = {
        resubscribed: () => resubscribed,
        failConfigStreamWhileInterrupted: () => {
          deliver?.();
          return deliver !== null;
        },
      };
    });
    await browser.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await coop.open(thread);

    const reply = screen.getByText("The command printed one JSON line.");
    await expect(reply.first()).toBeVisible();
    await app.screenshot("1-connected");

    const delivered = await browser.evaluate(() =>
      (window as unknown as { __fault: Fault }).__fault.failConfigStreamWhileInterrupted(),
    );
    expect(delivered).toBe(true);
    await expect
      .poll(() =>
        browser.evaluate(() => (window as unknown as { __fault: Fault }).__fault.resubscribed()),
      )
      .toBe(true);
    await app.screenshot("2-resubscribed");

    await screen.getByRole("textbox").fill("Are you still there?");
    await screen.getByRole("textbox").press("Enter");
    await expect(reply.nth(1)).toBeVisible();
    await app.screenshot("3-second-reply");
  },
);
