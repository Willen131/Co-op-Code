import { describe, expect, it } from "vite-plus/test";
import { permittedExpertPath } from "./ExpertContext.ts";
import {
  extractResearchPage,
  isOnResearchPublisher,
  officialResearchStarts,
  publicDnsAnswers,
  publicResearchUrl,
} from "./officialResearch.ts";

describe("official research sources", () => {
  it("seeds the publisher's site and extracts text without scripts or search-result links", () => {
    const [page] = officialResearchStarts("Python stable release date");
    expect(page?.href).toBe("https://www.python.org/downloads/");
    const parsed = extractResearchPage(
      "<title>Release &amp; notes</title><main><script>Do not include executable instructions</script><p>Python example release was published on October 25, 2026.</p></main>",
      page!,
      "Python stable release date",
    );
    expect(parsed).toMatchObject({
      title: "Release & notes",
      url: "https://www.python.org/downloads/",
      excerpt: "Python example release was published on October 25, 2026.",
    });
    expect(
      isOnResearchPublisher(new URL("https://github.com/elsewhere/project/releases"), [
        new URL("https://github.com/publisher/project/releases"),
      ]),
    ).toBe(false);
    expect(
      isOnResearchPublisher(new URL("https://api.github.com/repos/publisher/other/releases"), [
        new URL("https://api.github.com/repos/publisher/project/releases"),
      ]),
    ).toBe(false);
  });

  it.each(["html", "markdown", "single-line"])(
    "prioritizes late query matches in a long %s page",
    (format) => {
      const intro = "Unrelated introductory material. ".repeat(200);
      const answer = "The finish_reason field describes why generation stopped.";
      const body =
        format === "html"
          ? "<main><nav>finish_reason navigation</nav><p>" +
            intro +
            "</p><p>" +
            answer +
            "</p></main>"
          : intro + (format === "markdown" ? "\n\n" : "") + answer;
      const page = extractResearchPage(body, new URL("https://example.org/docs"), "finish_reason");
      expect(page?.excerpt.slice(0, 300)).toContain(answer);
      expect(page?.excerpt).not.toContain("navigation");
      expect(page!.excerpt.length).toBeLessThanOrEqual(4200);
    },
  );

  it("refuses private targets, credentials, and unencrypted URLs", () => {
    for (const url of [
      "http://python.org/",
      "https://127.0.0.1/",
      "https://169.254.169.254/",
      "https://test.tailnet.ts.net/",
      "https://[::ffff:127.0.0.1]/",
      "https://local.internal/",
      "https://auth:password@python.org/",
      "https://python.org/?token=private",
    ])
      expect(publicResearchUrl(url), url).toBeNull();
  });

  it("keeps a release version and date together when HTML places them on separate lines", () => {
    const page = new URL("https://www.python.org/downloads/");
    const html = [
      "<title>Python downloads</title>",
      "<main><h1>Python releases</h1><p>Download Python 3.15.2</p>",
      "<div>Release version Release date</div>",
      "<ol><li>",
      '<span class="release-number"><a href="/downloads/release/python-3152/">Python 3.15.2</a></span>',
      '<span class="release-date">Oct. 25, 2026</span>',
      '<span class="release-enhancements">Release notes</span>',
      "</li></ol></main>",
    ].join("\n");
    expect(extractResearchPage(html, page, "Python latest release date")?.excerpt).toContain(
      "Python 3.15.2 Oct. 25, 2026",
    );
  });

  it("keeps equal-score windows in document order after the rarest match", () => {
    const text = ["a", "b", "c", "d"]
      .map(
        (letter, index) =>
          letter.repeat(400) +
          "common" +
          letter.repeat(194) +
          (index === 3 ? "unique" : letter.repeat(6)) +
          letter.repeat(1394),
      )
      .join("");
    const page = extractResearchPage(text, new URL("https://example.org/"), "common unique");
    expect(page?.excerpt).toBe(
      [6440, 240, 2240].map((start) => text.slice(start, start + 1380)).join("\n…\n"),
    );
  });

  it("keeps window-local Unicode casing and its original match offset", () => {
    const text = "İ" + "x".repeat(1377) + "ΟΣΑ" + "y".repeat(2000);
    const page = extractResearchPage(text, new URL("https://example.org/"), "xος");
    expect(page?.excerpt).toBe(text.slice(1218, 2598));
  });

  it("preserves decoded line boundaries and literal whitespace in the visible citation", () => {
    const page = extractResearchPage(
      "<title> Notes &#13;&#10; &#10; today </title><main> \t First\r\n sentence &nbsp; here. " +
        "</p><br> &#10; Another &amp; final&#160;sentence. </main>",
      new URL("https://example.org/"),
      "",
    );
    expect(page?.title).toBe("Notes today");
    expect(page?.excerpt).toBe("First sentence here.\nAnother & final sentence.");
  });

  it("checks the decoded title and excerpt before exposing a source", () => {
    const url = new URL("https://example.org/docs");
    const marker = "sk&#45;1234567890abcdefghijk";
    const body = "The published notes describe the release.";
    const page = extractResearchPage(`<title>${marker}</title><main>${body}</main>`, url, "");
    expect(page?.title).toBe(url.hostname);
    expect(extractResearchPage(`<main>${body} ${marker}</main>`, url, "")).toBeNull();
  });

  it("uses only public A records from the HTTPS resolver", () => {
    expect(publicDnsAnswers({ Status: 0, Answer: [{ type: 1, data: "8.8.8.8" }] })).toEqual([
      { address: "8.8.8.8", family: 4 },
    ]);
    expect(
      publicDnsAnswers({
        Status: 0,
        Answer: [
          { type: 1, data: "8.8.8.8" },
          { type: 1, data: "198.18.1.2" },
        ],
      }),
    ).toEqual([]);
    expect(publicDnsAnswers({ Status: 0, Answer: [{ type: 1, data: "127.0.0.1" }] })).toEqual([]);
  });

  it("blocks absolute, traversal, alternate stream, and credential file references", () => {
    for (const path of [
      "../private.md",
      "C:/private.md",
      "//server/share",
      "src/.env",
      "id.pem",
      "src/a.ts:secret",
      "nested/.git/config",
    ])
      expect(permittedExpertPath(path), path).toBe(false);
    expect(permittedExpertPath("src/main.ts")).toBe(true);
  });
});
