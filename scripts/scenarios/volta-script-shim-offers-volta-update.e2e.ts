import { expect } from "e2e";
import * as HostProcess from "@coop-code/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { COOP_CODE_HOME } from "../e2e.config.ts";
import { runPromise, test, WEB } from "./coop.ts";

// Windows Volta 2 writes `bin/<tool>` scripts that run `volta run`, not links to `volta-shim`.
// Only this provider sees the fixture installers; their version replies require no registry.
const VOLTA_SCRIPT_SHIM = '#!/bin/bash\nvolta run "$(basename $0)" "$@"\n';
const FAKE_VOLTA = '#!/bin/sh\n[ "$1 $3" = "run --version" ] && echo 2.1.2 && exit 0\nexit 1\n';

const SettingsJson = Schema.fromJsonString(
  Schema.StructWithRest(
    Schema.Struct({ providerInstances: Schema.Record(Schema.String, Schema.Unknown) }),
    [Schema.Record(Schema.String, Schema.Unknown)],
  ),
);

const decodeSettings = Schema.decodeEffect(SettingsJson);
const encodeSettings = Schema.encodeEffect(SettingsJson);

const installVoltaOpenCode = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const voltaHome = path.join(COOP_CODE_HOME, "Volta");
  const windows = yield* HostProcess.isWindows;
  const bin = path.join(voltaHome, "bin");
  const shim = path.join(bin, windows ? "opencode.cmd" : "opencode");
  const executable = (file: string, text: string) =>
    fs
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(file, text)), Effect.andThen(fs.chmod(file, 0o755)));
  yield* executable(shim, windows ? "@echo off\r\nvolta run %~n0 %*\r\n" : VOLTA_SCRIPT_SHIM);
  yield* fs.makeDirectory(path.join(voltaHome, "tools", "image", "packages", "@opencode", "cli"), {
    recursive: true,
  });
  yield* executable(
    path.join(bin, windows ? "volta.cmd" : "volta"),
    windows
      ? '@echo off\r\nif "%~1 %~3"=="run --version" (echo 2.1.2 & exit /b 0)\r\nexit /b 1\r\n'
      : FAKE_VOLTA,
  );
  yield* executable(
    path.join(bin, windows ? "npm.cmd" : "npm"),
    windows
      ? '@echo off\r\nif "%~1"=="view" (echo "2.2.0" & exit /b 0)\r\nexit /b 1\r\n'
      : '#!/bin/sh\n[ "$1" = view ] || exit 1\nprintf \'"2.2.0"\\n\'\n',
  );

  const settingsPath = path.join(COOP_CODE_HOME, "userdata", "settings.json");
  const settings = yield* decodeSettings(yield* fs.readFileString(settingsPath));
  const env = yield* HostProcess.Environment;
  const opencode = {
    driver: "opencode",
    enabled: true,
    config: { binaryPath: shim },
    environment: [
      {
        name: "PATH",
        value: [bin, env.PATH ?? env.Path].filter(Boolean).join(windows ? ";" : ":"),
      },
    ],
  };
  yield* fs.writeFileString(
    settingsPath,
    yield* encodeSettings({
      ...settings,
      enableProviderUpdateChecks: false,
      providerInstances: { ...settings.providerInstances, opencode },
    }),
  );
});

test(
  "OpenCode installed through a Volta script shim offers a Volta update",
  WEB,
  async ({ coop, app, browser, screen }) => {
    await browser.emulateMedia({ colorScheme: "dark" });
    await coop.project("demo");
    await runPromise(installVoltaOpenCode);
    await coop.open("/settings/providers");
    const checks = screen.getByRole("switch", "Check for provider updates");
    await checks.check();
    await coop.open("/settings/providers?instanceId=opencode");

    // The list row and the detail header both carry the button; take the header's.
    const details = screen.getByRole("button", /view details/).last();
    await expect(details).toBeVisible({ timeout: 60_000 });
    await details.tap();
    await expect(screen.getByRole("dialog", "Update available")).toBeVisible();
    // Capture the settled popover, not its fade-in.
    await browser.evaluate(() => {
      const popover = document.querySelector('[role="dialog"][aria-label="Update available"]');
      for (const animation of popover?.getAnimations({ subtree: true }) ?? []) {
        if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
      }
      return null;
    });
    await app.screenshot("update-details");
    await expect(screen.getByText("volta install @opencode/cli@latest")).toBeVisible();
  },
);
