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
