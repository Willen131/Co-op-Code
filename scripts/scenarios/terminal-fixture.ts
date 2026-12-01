/// <reference lib="dom" />
import type { Browser } from "@e2e-dev/web";
import { expect, type Locator } from "e2e";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as FileSystem from "effect/FileSystem";

import { COOP_CODE_HOME } from "../e2e.config.ts";
import { runPromise } from "./coop.ts";

export const fixturePath = (root: string, file: string) =>
  runPromise(Effect.map(Path.Path, (path) => path.join(root, file)));

export const readFixtureText = (file: string) =>
  runPromise(
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.readFileString(file).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(""),
        ),
      ),
    ),
  );

export async function waitForShell(browser: Browser, input: Locator, project: string) {
  await expect(input).toHaveAttribute("data-workspace-focus-default", "");
  await input.focus();
  await expect
    .poll(
      async () => {
        await browser.keyboard.type("echo ready > shell-ready");
        await browser.keyboard.press("Enter");
        const marker = await readFixtureText(project + "/shell-ready");
        // Windows PowerShell 5 redirects as UTF-16LE, and modern shells use UTF-8.
        return marker.replaceAll("\0", "").trim().endsWith("ready");
      },
      { timeout: 30_000 },
    )
    .toBe(true);
}

export const resetEditor = () =>
  runPromise(
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.remove(COOP_CODE_HOME + "/editor-args.txt", { force: true }),
    ),
  );

export const editorArgs = async () => {
  const args = (await readFixtureText(COOP_CODE_HOME + "/editor-args.txt"))
    .trimEnd()
    .split(/\r?\n/);
  const path = await runPromise(Path.Path);
  return args.map((arg) => (path.isAbsolute(arg) ? path.normalize(arg) : arg));
};

export async function clickTerminalLink(browser: Browser, rowOffset = 0) {
  const canvas = await browser.evaluate(() => {
    const box = document
      .querySelector('[aria-label="Terminal input"]')
      ?.parentElement?.querySelector("canvas")
      ?.getBoundingClientRect();
    return box ? { x: box.x, y: box.y, height: box.height } : null;
  });
  if (!canvas) throw new Error("The terminal canvas is missing.");
  await browser.mouse.move(canvas.x + 16, canvas.y + canvas.height / 2 - rowOffset);
  await browser.keyboard.down("Control");
  try {
    await browser.mouse.down();
    await browser.mouse.up();
  } finally {
    await browser.keyboard.up("Control");
  }
}

export function printTerminalRows(
  row: { text: string } | { file: string; hash?: string; hostname?: boolean },
) {
  return `import { writeFileSync } from "node:fs";
import { hostname } from "node:os";

const row = ${JSON.stringify(row)};
let text = row.text;
if (row.file) {
  const uri = new URL(encodeURIComponent(row.file), import.meta.url);
  uri.hash = row.hash ?? "";
  if (row.hostname) uri.hostname = hostname();
  text = "\\x1b]8;;" + uri.href + "\\x1b\\\\CLICKME\\x1b]8;;\\x1b\\\\";
}
process.stdout.write((text + "\\r\\n").repeat(200), () =>
  writeFileSync("printed", process.argv[2] ?? "ready")
);
`;
}
