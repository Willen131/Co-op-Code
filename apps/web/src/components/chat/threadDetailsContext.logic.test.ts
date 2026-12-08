import { ProviderInstanceId, type AgentPreset } from "@coop-code/contracts";
import { expect, it } from "vite-plus/test";
import {
  outputPath,
  contextConnectors,
  contextOutputs,
  contextSpace,
  resolveThreadContextBudget,
  resolveThreadPresetMaxContextTokens,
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

it("resolves preset context cap from thread tag first, then matching agent preset", () => {
  const presets: ReadonlyArray<AgentPreset> = [
    {
      id: "focused",
      name: "Focused",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      readOnly: false,
      maxContextTokens: 128_000,
      maxTurnsFallback: 15,
      instructions: "",
    },
    {
      id: "uncapped",
      name: "Uncapped",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      readOnly: false,
      maxContextTokens: null,
      maxTurnsFallback: 15,
      instructions: "",
    },
  ];

  expect(
    resolveThreadPresetMaxContextTokens(["coop:preset:focused", "coop:max-tokens:96000"], presets),
  ).toBe(96_000);
  expect(resolveThreadPresetMaxContextTokens(["coop:preset:focused"], presets)).toBe(128_000);
  expect(resolveThreadPresetMaxContextTokens(["coop:preset:uncapped"], presets)).toBeNull();
  expect(resolveThreadPresetMaxContextTokens(["coop:preset:missing"], presets)).toBeNull();
  expect(resolveThreadPresetMaxContextTokens(undefined, presets)).toBeNull();
});

it("computes context budget with preset cap, overflow clamping, and model window fallback", () => {
  expect(
    resolveThreadContextBudget({
      usedTokens: 49_600,
      modelMaxTokens: 1_000_000,
      presetMaxContextTokens: 128_000,
      autoCompactThreshold: 900_000,
    }),
  ).toEqual({
    effectiveMaxTokens: 128_000,
    modelMaxTokens: 1_000_000,
    presetCap: 128_000,
    usesPresetCap: true,
    effectiveCompactAt: null,
    usedPercent: 39,
    space: { free: 78_400, buffer: 0 },
  });

  expect(
    resolveThreadContextBudget({
      usedTokens: 150_000,
      modelMaxTokens: 1_000_000,
      presetMaxContextTokens: 128_000,
      autoCompactThreshold: 110_000,
    }),
  ).toEqual({
    effectiveMaxTokens: 128_000,
    modelMaxTokens: 1_000_000,
    presetCap: 128_000,
    usesPresetCap: true,
    effectiveCompactAt: 110_000,
    usedPercent: 100,
    space: { free: 0, buffer: 0 },
  });

  expect(
    resolveThreadContextBudget({
      usedTokens: 49_600,
      modelMaxTokens: 0,
      presetMaxContextTokens: 128_000,
      autoCompactThreshold: null,
    }),
  ).toEqual({
    effectiveMaxTokens: 128_000,
    modelMaxTokens: 0,
    presetCap: 128_000,
    usesPresetCap: true,
    effectiveCompactAt: null,
    usedPercent: 39,
    space: { free: 78_400, buffer: 0 },
  });

  expect(
    resolveThreadContextBudget({
      usedTokens: 49_600,
      modelMaxTokens: 128_000,
      presetMaxContextTokens: 256_000,
      autoCompactThreshold: 110_000,
    }),
  ).toEqual({
    effectiveMaxTokens: 128_000,
    modelMaxTokens: 128_000,
    presetCap: null,
    usesPresetCap: false,
    effectiveCompactAt: 110_000,
    usedPercent: 39,
    space: { free: 60_400, buffer: 18_000 },
  });

  expect(
    resolveThreadContextBudget({
      usedTokens: 49_600,
      modelMaxTokens: 1_000_000,
      presetMaxContextTokens: null,
      autoCompactThreshold: 900_000,
    }),
  ).toEqual({
    effectiveMaxTokens: 1_000_000,
    modelMaxTokens: 1_000_000,
    presetCap: null,
    usesPresetCap: false,
    effectiveCompactAt: 900_000,
    usedPercent: 5,
    space: { free: 850_400, buffer: 100_000 },
  });
});
