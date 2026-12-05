import { describe, expect, it } from "vite-plus/test";

import { combinePullRequestWatchWakes, type PullRequestWatchWake } from "./pullRequestWatch.ts";

const WATCHING_CLOSING =
  "Look into each item and act on it as your task requires. This PR stays linked and watched, so do not link, watch, or list it again. End your turn when you are done, and Co-op Code wakes you on the next change. When you hand the work back to the user, call unwatch_pull_request first so the thread returns to their inbox.";

describe("combinePullRequestWatchWakes", () => {
  it("returns a single wake unchanged", () => {
    const wake: PullRequestWatchWake = {
      text: `PR #1 checks passed.\n\n${WATCHING_CLOSING}`,
      notification: { source: { kind: "monitor" }, outcome: "completed", summary: "#1: passed" },
    };
    expect(combinePullRequestWatchWakes([wake])).toBe(wake);
  });

  it("merges multiple wakes with one plural closing and prioritizes failed outcomes", () => {
    const combined = combinePullRequestWatchWakes([
      {
        text: `PR #1 checks passed.\n\n${WATCHING_CLOSING}`,
        notification: { source: { kind: "monitor" }, outcome: "completed", summary: "#1: passed" },
      },
      {
        text: `PR #2 checks failed.\n\n${WATCHING_CLOSING}`,
        notification: { source: { kind: "monitor" }, outcome: "failed", summary: "#2: failed" },
      },
    ]);
    expect(combined.notification).toEqual({
      source: { kind: "monitor" },
      outcome: "failed",
      summary: "#1: passed; #2: failed",
    });
    expect(combined.text).toContain("PR #1 checks passed.\n\nPR #2 checks failed.");
    expect(combined.text).toContain("Each PR Co-op Code still watches");
    expect(combined.text).not.toContain("This PR stays linked and watched");
  });
});
