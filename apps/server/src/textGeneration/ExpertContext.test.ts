import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { delegationCredentialGuard } from "./delegationCredentialGuard.ts";
import { makeExpertFileReader } from "./ExpertContext.ts";

function readRange(
  contents: string,
  start: number,
  end: number,
  mode: "block" | "redact" = "redact",
) {
  const reader = makeExpertFileReader(
    (relativePath) => Effect.succeed({ contents, relativePath, truncated: false }),
    delegationCredentialGuard(mode),
  );
  return reader.read({ kind: "file", path: "sample.txt", lines: { start, end } });
}

describe("expert file line ranges", () => {
  it.effect.each(["redact", "block", "minimal", "off"] as const)(
    "blocks sensitive tool reads and configured keys in %s",
    (mode) =>
      Effect.gen(function* () {
        const guard = delegationCredentialGuard(
          mode,
          "configured-test-value",
          "another-generator-key",
        );
        const reader = makeExpertFileReader(
          (relativePath) =>
            Effect.succeed({ relativePath, contents: "ordinary contents", truncated: false }),
          guard,
        );
        for (const path of [
          ".env",
          ".env.local",
          "cert.pem",
          "cert.key",
          "keys/id_rsa",
          "id_ed25519",
        ])
          expect((yield* Effect.flip(reader.read({ kind: "file", path }))).code).toBe(
            "blocked_secret",
          );
        for (const key of ["configured-test-value", "another-generator-key"]) {
          expect(guard.modelText(JSON.stringify({ summary: key }))).toBeNull();
          expect((yield* Effect.flip(guard.value("documentation " + key))).code).toBe(
            "blocked_secret",
          );
        }
      }),
  );
  it("redacts complete header values and preserves surrounding source and separators", () => {
    const guard = delegationCredentialGuard();
    for (const header of [
      "Authorization: Bearer synthetic-access-value",
      "Cookie: sid=synthetic; token=second",
    ]) {
      expect(guard.inspect("first\r\n" + header + "\nlast")?.value).toBe(
        "first\r\n<REDACTED>\nlast",
      );
    }
    const quoted = 'const password = "first\\\"part\r\nsecond part";\nnext();';
    expect(guard.inspect(quoted)?.value).toBe("const <REDACTED>\r\n<REDACTED>;\nnext();");
    expect(guard.inspect("show sk-1234567890abcdef here")?.value).toBe("show <REDACTED> here");
  });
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

  it.effect("redacts a multiline key before slicing its middle lines", () =>
    Effect.gen(function* () {
      const text =
        "first\r\n-----BEGIN PRIVATE KEY-----\r\nsynthetic\r\n-----END PRIVATE KEY-----\r\nlast";
      expect(yield* readRange(text, 2, 5)).toBe("<REDACTED>\r\n<REDACTED>\r\n<REDACTED>\r\nlast");
    }),
  );

  it.effect("checks credentials beyond the requested lines", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(
        readRange("safe\nsk-1234567890abcdefghijk", 1, 1, "block"),
      );
      expect(failure.code).toBe("blocked_secret");
    }),
  );
});
