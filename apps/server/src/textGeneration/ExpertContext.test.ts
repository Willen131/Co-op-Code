import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeExpertFileReader } from "./ExpertContext.ts";

function readRange(contents: string, start: number, end: number) {
  const reader = makeExpertFileReader((relativePath) =>
    Effect.succeed({ contents, relativePath, truncated: false }),
  );
  return reader.read({ kind: "file", path: "sample.txt", lines: { start, end } });
}

describe("expert file line ranges", () => {
  it.effect("counts empty lines and preserves CR and terminal LF within the range", () =>
    Effect.gen(function* () {
      const text = "first\r\n\nthird\rfourth\n";
      expect(yield* readRange(text, 1, 2)).toBe("first\r\n");
      expect(yield* readRange(text, 2, 8)).toBe("\nthird\rfourth\n");
      expect(yield* readRange(text, 4, 4)).toBe("");
      expect(yield* readRange("", 1, 1)).toBe("");
      expect((yield* Effect.flip(readRange(text, 5, 5))).detail).toContain("after the end");
    }),
  );

  it.effect("clips a range in UTF-16 code units and accepts up to 1001 lines", () =>
    Effect.gen(function* () {
      const long = "x".repeat(63_999) + "🙂";
      expect(yield* readRange("skip\n" + long + "\nnext", 2, 3)).toBe(long.slice(0, 64_000));
      const text = "a\n".repeat(1001);
      expect(yield* readRange(text, 1, 1001)).toBe(text.slice(0, -1));
      expect((yield* Effect.flip(readRange(text, 1, 1002))).code).toBe("invalid_context");
    }),
  );

  it.effect("checks credentials beyond the requested lines", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(readRange("safe\nsk-1234567890abcdefghijk", 1, 1));
      expect(failure.code).toBe("blocked_secret");
    }),
  );
});
