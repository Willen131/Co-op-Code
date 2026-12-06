// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { caseScopes, excludedScopes } from "./release-windows-offline-scopes.ts";

const root = NodePath.resolve(import.meta.dirname, "..");
const relativePath = (base: string, file: string) =>
  NodePath.relative(base, file).split(NodePath.sep).join("/");
const symlinkTests = new Map([
  [
    "packages/shared/src/atomicWrite.test.ts",
    ["keeps a symlinked file linked and rewrites its destination"],
  ],
  [
    "apps/server/src/vcs/GitVcsDriver.test.ts",
    [
      "checkpoint capture writes its index into the real git dir when cwd is a symlinked subdirectory",
    ],
  ],
  [
    "apps/server/src/serviceLauncher.test.ts",
    ["symlink", "dangling symlink"].map(
      (kind) => `restores the database when a migrating trial exits, with the database a ${kind}`,
    ),
  ],
]);

function requireNonadminSymlinks(temp: string) {
  const elevated = NodeChildProcess.execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
    ],
    { encoding: "utf8", windowsHide: true },
  ).trim();
  if (elevated !== "False") throw new Error("Run this gate from a non-elevated Windows shell.");

  using probe = NodeFS.mkdtempDisposableSync(NodePath.join(temp, "links-"));
  const target = NodePath.join(probe.path, "target");
  NodeFS.mkdirSync(target);
  NodeFS.writeFileSync(NodePath.join(target, "data"), "linked");
  try {
    NodeFS.symlinkSync(target, NodePath.join(probe.path, "dir-link"), "dir");
    const link = NodePath.join(probe.path, "file-link");
    NodeFS.symlinkSync(NodePath.join("dir-link", "data"), link, "file");
    if (NodeFS.readFileSync(link, "utf8") !== "linked") throw new Error("symlink read failed");
  } catch (cause) {
    throw new Error(
      "Windows must create and follow real file and directory symlinks as a standard user. Enable Developer Mode in Windows Settings (or grant Create symbolic links), open a non-elevated shell on a symlink-capable volume, and rerun the gate.",
      { cause },
    );
  }
  console.error("Non-elevated file and directory symlink probe passed.");
}

async function main() {
  const args = process.argv.slice(2);
  const { values } = NodeUtil.parseArgs({
    args: args[0] === "--" ? args.slice(1) : args,
    options: {
      list: { type: "boolean" },
      preflight: { type: "boolean" },
      "check-selection": { type: "boolean" },
      file: { type: "string", multiple: true },
      report: { type: "string" },
    },
  });
  const checkSelection = values["check-selection"];
  if ([values.list, values.preflight, checkSelection].filter(Boolean).length > 1)
    throw new Error("Choose one gate mode.");
  if (values.preflight && values.file) throw new Error("--preflight has a fixed file selection.");
  if (values.list && values.report) throw new Error("--list writes project/path pairs to stdout.");
  // oxlint-disable-next-line coop/no-global-process-runtime -- The release gate must probe its actual Windows token and filesystem.
  if (process.platform !== "win32") throw new Error("Run this gate on Windows.");
  process.chdir(root);
  const parent = NodePath.resolve(
    process.env.COOP_CODE_OFFLINE_GATE_DIR ?? NodePath.join(root, ".coop-code"),
  );
  NodeFS.mkdirSync(parent, { recursive: true });
  const fullRun = !values.list && !values.preflight && !checkSelection && !values.file;
  const output =
    values.report ?? (fullRun ? NodePath.join(parent, "windows-offline-result.json") : undefined);
  let reportPath = output;
  if (values.report !== undefined) {
    const path = NodePath.resolve(root, values.report);
    const parent = NodeFS.realpathSync(NodePath.dirname(path));
    const relative = relativePath(root, parent);
    if (relative === ".." || relative.startsWith("../") || NodePath.isAbsolute(relative))
      throw new Error("Choose a report path with an existing parent inside the workspace.");
    reportPath = NodePath.join(parent, NodePath.basename(path));
  }
  const scratch = NodeFS.mkdtempSync(NodePath.join(parent, "win-"));
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(async () => {
    try {
      await NodeFSP.rm(scratch, { recursive: true, force: true });
    } catch (cause) {
      // Windows input-method helpers can keep an isolated browser profile open beyond Vitest's exit.
      if (!["EBUSY", "EPERM", "ENOTEMPTY"].includes((cause as NodeJS.ErrnoException).code ?? ""))
        throw cause;
      console.error(
        `Windows still holds files in ${scratch}. Remove this fixture after its handles close.`,
      );
    }
  });
  const dir = (name: string) => {
    const path = NodePath.join(scratch, name);
    NodeFS.mkdirSync(path, { recursive: true });
    return path;
  };
  const home = dir("home");
  const temp = dir("tmp");
  // Keep the installed browser toolchain available when redirecting the Windows profile.
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.LOCALAPPDATA) {
    process.env.PLAYWRIGHT_BROWSERS_PATH = NodePath.join(process.env.LOCALAPPDATA, "ms-playwright");
  }
  delete process.env.COOP_CODE_TEST_KEEP_PROVIDER_ENV;
  await import(new URL("../packages/shared/src/testing/providerEnv.ts", import.meta.url).href);
  NodeFS.writeFileSync(NodePath.join(scratch, "package.json"), '{"type":"commonjs"}');
  Object.assign(process.env, {
    TEST: "true",
    VITEST: "true",
    NODE_ENV: "test",
    HOME: home,
    USERPROFILE: home,
    APPDATA: dir("roaming"),
    LOCALAPPDATA: dir("local"),
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    XDG_CONFIG_HOME: dir("config"),
    XDG_DATA_HOME: dir("data"),
    XDG_STATE_HOME: dir("state"),
    XDG_CACHE_HOME: dir("cache"),
    COOP_CODE_HOME: dir("coop"),
    COOP_CODE_RENDER_REPORT_DIR: dir("renders"),
    GIT_CEILING_DIRECTORIES: temp,
  });
  if (!values.list) requireNonadminSymlinks(temp);

  if (fullRun) {
    NodeChildProcess.execFileSync(
      process.execPath,
      ["--test", ".github/scripts/test-delta.test.cjs"],
      {
        stdio: "inherit",
        windowsHide: true,
      },
    );
  }

  const { createVitest } = await import("vite-plus/test/node");
  const testNames = [...symlinkTests.values()].flat();
  const vitest = await createVitest({
    root,
    run: true,
    watch: false,
    allowOnly: false,
    maxWorkers: 2,
    ...(values.preflight
      ? { project: ["root", "@coop-code/server"], testNamePattern: new RegExp(testNames.join("|")) }
      : {}),
  });
  try {
    const discovered = await vitest.getRelevantTestSpecifications();
    const files = new Set(discovered.map((spec) => relativePath(root, spec.moduleId)));
    const excluded = new Set(excludedScopes.flatMap((scope) => scope.files));
    const rules = new Map(caseScopes.map((scope) => [scope.file, scope]));
    const requested = values.preflight ? [...symlinkTests.keys()] : values.file;
    for (const file of [
      ...symlinkTests.keys(),
      ...(requested ?? []),
      ...(values.preflight ? [] : [...excluded, ...rules.keys()]),
    ]) {
      if (!files.has(file)) throw new Error(`Missing Vitest file: ${file}`);
    }
    const specs = discovered.filter((spec) => {
      const file = relativePath(root, spec.moduleId);
      if (requested && !requested.includes(file)) return false;
      if (excluded.has(file)) return false;
      return !checkSelection || requested !== undefined || rules.has(file);
    });
    if (!specs.length) throw new Error("No Vitest entries selected.");
    if (!values.preflight)
      console.error(
        `Windows offline: ${specs.length}/${discovered.length} project/file entries, ${excluded.size} excluded files, ${rules.size} files with named exclusions.`,
      );
    if (values.list) {
      for (const spec of specs)
        console.log(`${spec.project.name}\t${relativePath(root, spec.moduleId)}`);
      return;
    }
    await vitest.standalone();
    const issues: string[] = [];
    // Both Vitest pools carry per-file test IDs. The browser pool drops per-file RegExp patterns.
    const mixed = specs.filter(
      (spec) => !values.preflight && rules.has(relativePath(root, spec.moduleId)),
    );
    const baseline = mixed.length ? await vitest.collectTests(mixed) : undefined;
    // Collection leaves Playwright's manual mock routes on the browser context reused for execution.
    for (const project of new Set(mixed.map((spec) => spec.project))) {
      await project.browser?.closeBrowserProvider();
    }
    const baselineStates = new Map<string, string>();
    for (const spec of mixed) {
      const file = relativePath(root, spec.moduleId);
      const rule = rules.get(file)!;
      const missingNames = new Set(rule.names);
      const excludedNames = new Set([...rule.names, ...(rule.optional ?? [])]);
      const mod = spec.testModule;
      if (!mod || mod.state() === "failed") issues.push(`Could not collect mixed suite: ${file}`);
      spec.testIds = [];
      for (const test of mod?.children.allTests() ?? []) {
        missingNames.delete(test.fullName);
        if (!excludedNames.has(test.fullName)) {
          spec.testIds.push(test.id);
          if (checkSelection) baselineStates.set(test.id, test.result().state);
        }
      }
      if (missingNames.size) {
        spec.testIds = [];
        for (const name of missingNames) issues.push(`Stale exclusion: ${file} > ${name}`);
      }
    }
    const results = [];
    if (checkSelection) {
      results.push(await vitest.collectTests(specs));
    } else {
      const nodeSpecs = specs.filter((spec) => !spec.project.config.browser.enabled);
      if (nodeSpecs.length) results.push(await vitest.runTestSpecifications(nodeSpecs));
      // Long-lived Chromium renderers can disconnect before the final files create their testers.
      const browserSpecs = specs.filter((spec) => spec.project.config.browser.enabled);
      const batchSize = 120;
      for (let start = 0; start < browserSpecs.length; start += batchSize) {
        const batch = browserSpecs.slice(start, start + batchSize);
        results.push(await vitest.runTestSpecifications(batch));
        for (const project of new Set(batch.map((spec) => spec.project))) {
          await project.browser?.closeBrowserProvider();
        }
      }
    }
    const unhandledErrors = [
      ...(baseline?.unhandledErrors ?? []),
      ...results.flatMap((result) => result.unhandledErrors),
    ];
    // Vitest returns cumulative module state, but clears unhandled errors between runs.
    const testModules = results.at(-1)!.testModules;
    const missing = new Set(specs.map((spec) => spec.taskId));
    const totals = { passed: 0, failed: 0, pending: 0, skipped: 0, excluded: 0 };
    const modules = testModules.map((mod) => {
      const file = relativePath(root, mod.moduleId);
      if (!missing.delete(mod.id)) issues.push(`Unexpected module: ${mod.project.name} ${file}`);
      const rule = values.preflight ? undefined : rules.get(file);
      const excludedNames = new Set([...(rule?.names ?? []), ...(rule?.optional ?? [])]);
      if (!checkSelection && mod.state() === "pending") issues.push(`Unfinished module: ${file}`);
      const assertions = Array.from(mod.children.allTests(), (test) => {
        const name = test.fullName;
        const outcome = test.result();
        const isExcluded = excludedNames.has(name);
        if (isExcluded) {
          if (outcome.state !== "skipped") issues.push(`Exclusion did not skip: ${file} > ${name}`);
        } else if (checkSelection && rule) {
          if (baselineStates.get(test.id) !== outcome.state)
            issues.push(`Retained case changed: ${file} > ${name}`);
          baselineStates.delete(test.id);
        }
        totals[outcome.state]++;
        if (isExcluded) totals.excluded++;
        return {
          name,
          state: outcome.state,
          ...(isExcluded && { excluded: true }),
          ...(outcome.state === "failed" && {
            errors: outcome.errors.map((error) => error.message?.slice(0, 1000)),
          }),
        };
      });
      return {
        project: mod.project.name,
        file,
        state: mod.state(),
        assertions,
        errors: mod.errors().map((error) => error.message),
      };
    });
    for (const id of missing) issues.push(`Missing module: ${id}`);
    for (const id of baselineStates.keys()) issues.push(`Missing retained test: ${id}`);
    if (unhandledErrors.length || testModules.some((mod) => mod.state() === "failed")) {
      process.exitCode = 1;
    }
    for (const [file, names] of symlinkTests) {
      if (checkSelection || (requested && !requested.includes(file))) continue;
      const mod = testModules.find((entry) => relativePath(root, entry.moduleId) === file);
      const passed = new Set(
        Array.from(mod?.children.allTests("passed") ?? [], (test) => test.name),
      );
      for (const name of names) {
        if (!passed.has(name)) issues.push(`Required symlink test did not pass: ${file} > ${name}`);
      }
    }
    if (reportPath) {
      const report = {
        mode: checkSelection
          ? "selection"
          : values.preflight
            ? "preflight"
            : requested
              ? "targeted"
              : "full",
        discovered: discovered.length,
        selected: specs.length,
        totals,
        modules,
        issues,
        unhandledErrors: unhandledErrors.map((error) =>
          error && typeof error === "object" && "message" in error
            ? {
                name: "name" in error ? String(error.name) : "Error",
                message: String(error.message),
                ...("VITEST_TEST_PATH" in error &&
                  typeof error.VITEST_TEST_PATH === "string" && {
                    file: relativePath(root, NodePath.resolve(root, error.VITEST_TEST_PATH)),
                  }),
                ...("VITEST_TEST_NAME" in error && { test: String(error.VITEST_TEST_NAME) }),
              }
            : { message: String(error) },
        ),
      };
      const stage = NodePath.join(scratch, "report.json");
      NodeFS.writeFileSync(stage, JSON.stringify(report));
      NodeFS.renameSync(stage, reportPath);
      console.error(`Windows offline result: ${reportPath}`);
    }
    if (issues.length) throw new Error(issues.join("\n"));
  } finally {
    await vitest.close();
  }
}

await main();
