import { expect, it } from "@effect/vitest";
import { ClosedTerminals } from "./ClosedTerminals.ts";

it("preserves stale resume protection through churn and releases deleted threads' individual markers", () => {
  const closed = new ClosedTerminals();
  try {
    for (let i = 0; i < 10000; i++) closed.add("active", String(i));
    expect(closed.has("active", "0")).toBe(true);
    closed.reopen("active", "0");
    expect(closed.has("active", "0")).toBe(false);
    expect(closed.has("active", "9999")).toBe(true);
    closed.markThreadDeleted("active");
    expect(closed.has("active", "0")).toBe(true);
    expect(closed.has("other", "9999")).toBe(false);
  } finally {
    closed.dispose();
  }
});
