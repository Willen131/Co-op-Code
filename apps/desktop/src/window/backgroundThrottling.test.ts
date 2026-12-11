import { describe, expect, it, vi } from "vite-plus/test";
import type * as Electron from "electron";

import { holdBackgroundThrottlingOff } from "./backgroundThrottling.ts";

describe("holdBackgroundThrottlingOff", () => {
  it("re-enables throttling only after the last named hold is released", () => {
    const setBackgroundThrottling = vi.fn();
    const contents = { setBackgroundThrottling } as unknown as Electron.WebContents;

    holdBackgroundThrottlingOff(contents, "first-reveal", true);
    holdBackgroundThrottlingOff(contents, "frame-capture", true);
    holdBackgroundThrottlingOff(contents, "first-reveal", false);
    expect(setBackgroundThrottling.mock.calls).toEqual([[false], [false], [false]]);

    holdBackgroundThrottlingOff(contents, "frame-capture", false);
    expect(setBackgroundThrottling.mock.calls).toEqual([[false], [false], [false], [true]]);
  });
});
