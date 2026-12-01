import { expect, it } from "@effect/vitest";
import { PrLookupEpochs } from "./prLookupEpochs.ts";

it("invalidates and evicts epochs without reusing a stale generation", () => {
  const epochs = new PrLookupEpochs(2048);
  const first = epochs.current("first");
  expect(epochs.current("first")).toBe(first);
  const bumped = epochs.bump("first");
  expect(bumped).toBeGreaterThan(first);
  for (let i = 0; i < 6144; i++) epochs.bump(String(i));
  const last = epochs.current("6143");
  expect(epochs.current("first")).toBeGreaterThan(last);
  expect(epochs.current("6143")).toBe(last);
});
