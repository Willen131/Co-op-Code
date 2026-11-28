import { expect, it } from "@effect/vitest";
import { upsertServiceEnv } from "./service.ts";

it("rewrites only the named service.env keys and keeps the user's lines", () => {
  const before = [
    "# my settings",
    "COOP_CODE_PORT=4000",
    "export COOP_CODE_LAN=0",
    "COOP_CODE_LAN=1",
    "",
  ];
  expect(
    upsertServiceEnv(before.join("\n"), { COOP_CODE_LAN: "true", COOP_CODE_HOST: undefined }),
  ).toBe(["# my settings", "COOP_CODE_PORT=4000", "COOP_CODE_LAN=true", ""].join("\n"));
  expect(upsertServiceEnv("", { COOP_CODE_LAN: "false" })).toBe("COOP_CODE_LAN=false\n");
  expect(
    upsertServiceEnv('COOP_CODE_LAN="a\nb"\nCUSTOM="x\nCOOP_CODE_LAN=y"\nCOOP_CODE_LAN=true\n', {
      COOP_CODE_LAN: "false",
    }),
  ).toBe('COOP_CODE_LAN=false\nCUSTOM="x\nCOOP_CODE_LAN=y"\n');
  expect(
    upsertServiceEnv('COOP_CODE_LAN=\u00a0"unused\nCUSTOM=keep\nEND="\nCOOP_CODE_LAN=true\n', {
      COOP_CODE_LAN: "false",
    }),
  ).toBe('COOP_CODE_LAN=false\nCUSTOM=keep\nEND="\n');
  const long = `CUSTOM="${"\n".repeat(130_000)}"\n`;
  expect(upsertServiceEnv(`${long}COOP_CODE_LAN=true\n`, { COOP_CODE_LAN: "false" })).toBe(
    `${long}COOP_CODE_LAN=false\n`,
  );
});
