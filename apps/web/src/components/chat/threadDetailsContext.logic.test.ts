import { expect, it } from "vite-plus/test";
import {
  outputPath,
  contextConnectors,
  contextOutputs,
  contextSpace,
} from "./threadDetailsContext.logic";

it("counts the auto-compaction buffer only within remaining capacity", () => {
  expect(contextSpace(120, 1_000, 900)).toEqual({ free: 780, buffer: 100 });
  expect(contextSpace(950, 1_000, 900)).toEqual({ free: 0, buffer: 50 });
  expect(contextSpace(1_050, 1_000, 900)).toEqual({ free: 0, buffer: 0 });
  expect(contextSpace(120, 1_000, null)).toEqual({ free: 880, buffer: 0 });
});

it("lists reported integrations once and omits other tool sources", () => {
  const integration = { kind: "integration", key: "example", name: "Example" };
  expect(
    contextConnectors([
      { item: { toolSource: integration } },
      { item: { toolSource: { kind: "browser", key: "browser", name: "Browser" } } },
      { item: { toolSource: integration } },
    ] as never),
  ).toEqual([integration]);
});
it("keeps POSIX roots, Windows drives and UNC shares", () => {
  expect(outputPath("file:///Users/me/a%20b.md")).toBe("/Users/me/a b.md");
  expect(outputPath("file:///C:/Work/a.ts#L4")).toBe("C:/Work/a.ts");
  expect(outputPath("file://host/share/a.txt")).toBe("//host/share/a.txt");
  expect(outputPath("https://example.com/a.md")).toBeNull();
  expect(contextOutputs()).toEqual([]);
  expect(
    contextOutputs(
      [],
      [
        {
          role: "assistant",
          streaming: false,
          text: "[one](/a/demo.md) [two](/b/demo.md) [same](/a/demo.md)",
        },
      ],
    ).map((entry) => entry.fullPath),
  ).toEqual(["/a/demo.md", "/b/demo.md"]);
});
