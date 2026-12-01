import { describe, expect, it } from "vite-plus/test";
import { localUsageHomes, resolveLocalUsageDirectory } from "./pathExpansion.ts";

describe("local usage paths", () => {
  it("resolves Windows profile, roaming, local and Linux subsystem paths", () => {
    const options = {
      home: "C:\\Users\\test",
      environment: {
        APPDATA: "C:\\Users\\test\\AppData\\Roaming",
        LOCALAPPDATA: "D:\\AppData\\Local",
      },
      windows: true,
    };
    expect(localUsageHomes({ ...options, tool: "claude", explicit: undefined })).toEqual([
      "C:\\Users\\test\\.claude",
      "C:\\Users\\test\\AppData\\Roaming\\claude",
      "D:\\AppData\\Local\\claude",
    ]);
    expect(resolveLocalUsageDirectory("%userprofile%/agent-data", options)).toBe(
      "C:\\Users\\test\\agent-data",
    );
    expect(resolveLocalUsageDirectory("%localappdata%\\logs", options)).toBe(
      "D:\\AppData\\Local\\logs",
    );
    expect(
      localUsageHomes({
        ...options,
        tool: "codex",
        explicit: "\\\\wsl.localhost\\Ubuntu\\home\\test\\.codex",
      }),
    ).toEqual(["\\\\wsl.localhost\\Ubuntu\\home\\test\\.codex"]);
    expect(resolveLocalUsageDirectory("\\\\remote\\share\\logs", options)).toBeUndefined();
    expect(resolveLocalUsageDirectory("C:relative", options)).toBeUndefined();
    expect(resolveLocalUsageDirectory("\\root-relative", options)).toBeUndefined();
  });

  it.each(["/Users/test", "/home/test"])("resolves the home and XDG paths under %s", (home) => {
    const options = { home, windows: false, environment: { XDG_CONFIG_HOME: "/var/agent-config" } };
    expect(resolveLocalUsageDirectory("~/logs", options)).toBe(home + "/logs");
    expect(resolveLocalUsageDirectory("$XDG_CONFIG_HOME/codex", options)).toBe(
      "/var/agent-config/codex",
    );
    expect(localUsageHomes({ ...options, tool: "codex", explicit: undefined })).toEqual([
      home + "/.codex",
      "/var/agent-config/codex",
    ]);
    expect(localUsageHomes({ ...options, tool: "codex", explicit: "relative/logs" })).toEqual([]);
    expect(resolveLocalUsageDirectory("$MISSING/codex", options)).toBeUndefined();
  });
});
