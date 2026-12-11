import { describe, expect, it } from "@effect/vitest";

import { parseIgnoreFile } from "./IgnorePatterns.ts";

const decide = (contents: string, path: string, isFolder = false) =>
  parseIgnoreFile(contents).decide(path, isFolder);

describe("parseIgnoreFile", () => {
  it("lets the last matching pattern decide, including negations", () => {
    expect(decide("*keep*\n!*keep*\n", "sub/keep-link.ts")).toBe("included");
    expect(decide("!*keep*\n*keep*\n", "sub/keep-link.ts")).toBe("ignored");
    expect(decide("# comment\n\nother\n", "keep.ts")).toBeUndefined();
  });

  it("anchors patterns that contain a slash and matches bare names at any depth", () => {
    expect(decide("link", "a/b/link")).toBe("ignored");
    expect(decide("/link", "a/link")).toBeUndefined();
    expect(decide("/link", "link")).toBe("ignored");
    expect(decide("a/link", "x/a/link")).toBeUndefined();
    expect(decide("a/*.ts", "a/b/c.ts")).toBeUndefined();
    expect(decide("link", "blink")).toBeUndefined();
    expect(decide("link", "a/blink")).toBeUndefined();
  });

  it("supports globstars, classes, escapes, and folder-only patterns", () => {
    expect(decide("**/gen/*.ts", "gen/a.ts")).toBe("ignored");
    expect(decide("a/**/b", "a/x/y/b")).toBe("ignored");
    expect(decide("a/**/b", "a/b")).toBe("ignored");
    expect(decide("foo/**/bar", "foo/xbar")).toBeUndefined();
    expect(decide("foo/**/bar", "foo/x/ybar")).toBeUndefined();
    expect(decide("out/**", "out/x/y")).toBe("ignored");
    expect(decide("link-[0-9]", "link-7")).toBe("ignored");
    expect(decide("link-[!0-9]", "link-7")).toBeUndefined();
    expect(decide("link-?", "link-/")).toBeUndefined();
    expect(decide("link-?", "link-ø")).toBeUndefined();
    expect(decide("link-??", "link-ø")).toBe("ignored");
    expect(decide("link-ø", "link-ø")).toBe("ignored");
    expect(decide("\\!bang\n\\#hash\nstar\\*", "!bang")).toBe("ignored");
    expect(decide("\\!bang\n\\#hash\nstar\\*", "#hash")).toBe("ignored");
    expect(decide("\\!bang\n\\#hash\nstar\\*", "starx")).toBeUndefined();
    expect(decide("dist/", "dist")).toBeUndefined();
    expect(decide("dist/", "dist", true)).toBe("ignored");
  });

  it("matches adversarial patterns in linear time", () => {
    // A backtracking regex takes seconds to reject this pair; the vitest timeout catches that.
    expect(decide("a*a*a*a*a*a*a*a*b\n", "a".repeat(200))).toBeUndefined();
    expect(decide("a*a*a*a*a*a*a*a*b\n", `${"a".repeat(200)}b`)).toBe("ignored");
    const pattern = `${"a*".repeat(20)}b\n`;
    expect(decide(pattern, `${"a".repeat(200)}c`)).toBeUndefined();
    expect(decide(pattern.repeat(50), `${"a".repeat(1_000)}c`)).toBeUndefined();
    expect(decide(pattern, `${"a".repeat(200)}b`)).toBe("ignored");
  });

  it("parses unclosed classes in linear time", () => {
    // Rescanning the rest of the line for each `[` stalls for over a minute here; linear takes ms.
    expect(decide("[".repeat(30_000), "[".repeat(30_000))).toBe("ignored");
    expect(decide(`${"[".repeat(30_000)}]`, "x")).toBeUndefined();
    expect(decide("[a][", "a[")).toBe("ignored");
  });

  it("handles empty paths, empty ignore files, and CRLF line endings", () => {
    expect(decide("", "")).toBeUndefined();
    expect(decide("# comment\r\n   \r\n", "src/index.ts")).toBeUndefined();
    expect(decide("*.ts\nfoo\n/bar\nout/**\n*mid*\npre*\n", "")).toBeUndefined();
    expect(decide("*\n", "")).toBe("ignored");
    expect(decide("dist\r\n*.log\r\n", "app/dist")).toBe("ignored");
    expect(decide("dist\r\n*.log\r\n", "app/out.log")).toBe("ignored");
  });

  it("handles multi-byte UTF-8 paths, byte classes, and buffer growth", () => {
    expect(decide("目录/文件.ts\n", "目录/文件.ts")).toBe("ignored");
    expect(decide("文件.ts\n", "深层/目录/文件.ts")).toBe("ignored");
    expect(decide("*.日志\n", "a/记录.日志")).toBe("ignored");
    expect(decide("记录*\n", "a/记录-2026.txt")).toBe("ignored");
    expect(decide("*记录*\n", "a/我的记录.txt")).toBe("ignored");
    // UTF-8 byte classes: `ø` is 2 bytes, `[.-0]` never matches `/`, leading `]` is literal.
    expect(decide("[ø]", "ø")).toBeUndefined();
    expect(decide("[ø][ø]", "ø")).toBe("ignored");
    expect(decide("[!a-z][!a-z]", "ø")).toBe("ignored");
    expect(decide("[^0-9]", "7")).toBeUndefined();
    expect(decide("[^0-9]", "x")).toBe("ignored");
    expect(decide("a[.-0]b", "a/b")).toBeUndefined();
    expect(decide("a[.-0]b", "a.b")).toBe("ignored");
    expect(decide("[]a]", "]")).toBe("ignored");
    const longUtf8 = `${"目录/".repeat(200)}目标.日志`;
    expect(decide("*.日志\n", longUtf8)).toBe("ignored");
    expect(decide("目标.日志\n", longUtf8)).toBe("ignored");
  });

  it("handles escaped bangs, hashes, slashes, and trailing spaces", () => {
    expect(decide("foo\\ \n", "foo ")).toBe("ignored");
    expect(decide("foo\\ \n", "foo")).toBeUndefined();
    expect(decide("foo   \n", "foo")).toBe("ignored");
    expect(decide("foo\\   \n", "foo ")).toBe("ignored");
    expect(decide("a\\/b\n", "a/b")).toBe("ignored");
    expect(decide("a\\/b\n", "x/a/b")).toBeUndefined();
    expect(decide("a\\/b\n", "xa/b")).toBeUndefined();
    expect(decide("\\/\n", "/")).toBe("ignored");
    expect(decide("\\/\n", "a/")).toBeUndefined();
    expect(decide("foo\\/\n", "foo/")).toBe("ignored");
    expect(decide("foo\\/\n", "a/foo/")).toBe("ignored");
    expect(decide("foo\\/\n", "foo", true)).toBeUndefined();
  });

  it("enforces globstar segment boundaries and anchored prefixes", () => {
    expect(decide("**/bar\n", "bar")).toBe("ignored");
    expect(decide("**/bar\n", "x/y/bar")).toBe("ignored");
    expect(decide("**/bar\n", "xbar")).toBeUndefined();
    expect(decide("a/**/b\n", "xa/b")).toBeUndefined();
    expect(decide("a/**/b\n", "a/xb")).toBeUndefined();
    expect(decide("a**b\n", "a/b")).toBeUndefined();
    expect(decide("a**b\n", "axxxb")).toBe("ignored");
    expect(decide("out/**\n", "out/")).toBe("ignored");
    expect(decide("out/**\n", "out")).toBeUndefined();
    expect(decide("out/**\n", "x/out/a")).toBeUndefined();
  });

  it("preserves negation and folder-only precedence across fast-path runs", () => {
    const literalRun = parseIgnoreFile("node_modules\ndist\nbuild\ncoverage\n!dist/\n.cache\n");
    expect(literalRun.decide("a/dist", false)).toBe("ignored");
    expect(literalRun.decide("a/dist", true)).toBe("included");
    expect(literalRun.decide("node_modules", false)).toBe("ignored");
    expect(literalRun.decide("a/build", false)).toBe("ignored");
    expect(literalRun.decide("dist/", true)).toBeUndefined();

    const extRun = parseIgnoreFile("*.log\n*.tmp\n*.map\n*.bak\n!*.log\n**/*.swp\n!*.tmp/\n");
    expect(extRun.decide("a/app.log", false)).toBe("included");
    expect(extRun.decide("a/b/c.swp", false)).toBe("ignored");
    expect(extRun.decide(".tmp", false)).toBe("ignored");
    expect(extRun.decide(".tmp", true)).toBe("included");
    expect(extRun.decide("dir.tmp/file.txt", false)).toBeUndefined();

    const multiDotOverride = parseIgnoreFile("*.log\n*.tmp\n*.map\n*.bak\n*.ts\n!*.d.ts\n");
    expect(multiDotOverride.decide("a/types.d.ts", false)).toBe("included");
    expect(multiDotOverride.decide("a/index.ts", false)).toBe("ignored");

    const interleaved = parseIgnoreFile("a\nb\nc\nd\n!*\ne\nf\ng\nh\n");
    expect(interleaved.decide("a", false)).toBe("included");
    expect(interleaved.decide("e", false)).toBe("ignored");
  });
});
