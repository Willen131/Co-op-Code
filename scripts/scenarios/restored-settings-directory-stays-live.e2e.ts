// @effect-diagnostics-next-line nodeBuiltinImport:off -- Windows directory junctions need an explicit link type.
import * as NodeFSP from "node:fs/promises";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { COOP_CODE_HOME, WINDOWS } from "../e2e.config.ts";
import { runPromise, test, WEB } from "./coop.ts";

const decodeSettings = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

test(
  "Maintenance reflects edits to linked settings after restoring their directory",
  WEB,
  async ({ coop, app, screen }) => {
    await coop.project("settings-restore");
    const settingsPath = `${COOP_CODE_HOME}/userdata/settings.json`;
    const junction = WINDOWS;
    const active = junction ? `${COOP_CODE_HOME}/userdata` : `${COOP_CODE_HOME}/active-settings`;
    const previous = `${COOP_CODE_HOME}/old-settings`;
    const restored = `${COOP_CODE_HOME}/restored-settings`;
    const original = await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return yield* fs.readFileString(settingsPath);
      }),
    );
    const settings = decodeSettings(original);
    const contents = (days: number) =>
      JSON.stringify({
        ...settings,
        storageCleanup: { logsAfterDays: days },
      });

    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        if (junction) {
          yield* Effect.promise(() =>
            NodeFSP.symlink(`${COOP_CODE_HOME}/scenario-state`, restored, "junction"),
          );
          yield* fs.writeFileString(settingsPath, contents(5));
          return;
        }
        yield* fs.makeDirectory(active);
        yield* fs.makeDirectory(restored);
        yield* fs.writeFileString(`${active}/settings.json`, contents(5));
        yield* fs.writeFileString(`${restored}/settings.json`, contents(7));
        yield* fs.symlink(`${active}/settings.json`, `${settingsPath}.link`);
        yield* fs.rename(`${settingsPath}.link`, settingsPath);
      }),
    );
    try {
      await coop.open("/settings/maintenance");
      const days = screen.getByLabel("Delete old rotated logs in days");
      await days.scrollIntoView();
      await expect(days).toHaveValue("5");
      await runPromise(
        Effect.flatMap(FileSystem.FileSystem, (fs) =>
          fs.writeFileString(`${active}/settings.json`, contents(7)),
        ),
      );
      await expect(days).toHaveValue("7");

      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          if (!junction) yield* fs.writeFileString(`${restored}/settings.json`, contents(8));
          yield* fs.rename(active, previous);
          yield* Effect.gen(function* () {
            if (junction) yield* fs.writeFileString(`${restored}/settings.json`, contents(8));
            yield* fs.rename(restored, active);
          }).pipe(Effect.onError(() => fs.rename(previous, active).pipe(Effect.orDie)));
        }),
      );
      try {
        await expect(days).toHaveValue("8");
      } catch (error) {
        await app.screenshot("retention-after-settings-directory-restore");
        throw error;
      }
      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(`${active}/settings.json`, contents(9));
        }),
      );
      try {
        await expect(days).toHaveValue("9");
        await runPromise(
          Effect.flatMap(FileSystem.FileSystem, (fs) =>
            fs.writeFileString(`${active}/settings.json`, contents(11)),
          ),
        );
        await expect(days).toHaveValue("11");
      } finally {
        await app.screenshot("retention-after-settings-directory-restore");
      }
    } finally {
      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(`${settingsPath}.original`, original);
          yield* fs.rename(`${settingsPath}.original`, settingsPath);
          for (const directory of junction ? [previous, restored] : [active, previous, restored]) {
            yield* fs.remove(directory, { recursive: true, force: true });
          }
        }),
      );
    }
  },
);
