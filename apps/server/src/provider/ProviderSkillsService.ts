import {
  DesktopManageSkillsSkill,
  ProviderSkillsError,
  type ProviderManagedSkillRow,
  type ProviderSkillDetail,
  type ProviderSkillsDetailInput,
  type ProviderSkillsListInput,
  type ProviderSkillsListResult,
  type ProviderSkillsReadBundledFileInput,
  type ProviderSkillsReadBundledFileResult,
  type ServerProviderSkill,
} from "@coop-code/contracts";
import * as HostProcess from "@coop-code/shared/HostProcess";
import {
  BUNDLED_FILES_LIMIT,
  BUNDLED_SCAN_CAP,
  BUNDLED_MAX_DEPTH,
  DISABLED_SKILL_SUFFIX as suffix,
  MANAGED_SKILLS_REGISTRY_FILENAME,
  HOME_SKILL_ROOTS,
  PROJECT_SKILL_ROOTS,
  isUncPath,
  hasDotDotSegment,
  isWithinRoot,
  isProtectedSkillScope,
  isExcludedSkillEntry,
  isSkillDocument,
  parseSkillMarkdown,
} from "@coop-code/shared/skillFiles";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const limit = 256 * 1024;
const decodeRecords = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Struct({ skill: DesktopManageSkillsSkill })),
  ),
);
const messages = {
  access_denied: "Skill file access denied.",
  invalid_path: "Invalid skill file path.",
  not_found: "Skill file not found.",
  too_large: "Skill file exceeds 256 KiB.",
  binary_file: "Cannot preview a binary skill file.",
  read_failed: "Could not read the skill file.",
} as const;
const reject = (reason: keyof typeof messages) =>
  Effect.fail(new ProviderSkillsError({ reason, message: messages[reason] }));

export class ProviderSkillsService extends Context.Service<
  ProviderSkillsService,
  {
    readonly list: (
      input: ProviderSkillsListInput,
    ) => Effect.Effect<ProviderSkillsListResult, ProviderSkillsError>;
    readonly detail: (
      input: ProviderSkillsDetailInput,
    ) => Effect.Effect<ProviderSkillDetail, ProviderSkillsError>;
    readonly readBundledFile: (
      input: ProviderSkillsReadBundledFileInput,
    ) => Effect.Effect<ProviderSkillsReadBundledFileResult, ProviderSkillsError>;
  }
>()("@coop-code/server/provider/ProviderSkillsService") {}

const make = Effect.gen(function* () {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const recordsFile = path.join(config.stateDir, MANAGED_SKILLS_REGISTRY_FILENAME);
  const validPath = (file: string) =>
    path.isAbsolute(file) && !isUncPath(file) && !hasDotDotSegment(file) && !file.includes("\0");
  const stat = (file: string) => fs.lstat(file).pipe(Effect.orElseSucceed(() => undefined));
  const real = (file: string) => fs.realPath(file).pipe(Effect.orElseSucceed(() => undefined));

  const allowedRoots = Effect.fn("ProviderSkillsService.allowedRoots")(function* (cwd?: string) {
    const roots = HOME_SKILL_ROOTS.map((root) => path.join(home, root));
    if (!cwd || !validPath(cwd)) return roots;
    const project = path.resolve(cwd);
    if (project === path.parse(project).root) return roots;
    const parents = [project];
    for (let dir = project; dir !== path.dirname(dir); dir = path.dirname(dir)) {
      if (yield* stat(path.join(dir, ".git"))) {
        for (let child = project; child !== dir;) {
          child = path.dirname(child);
          parents.push(child);
        }
        break;
      }
      if (dir === home) break;
    }
    return roots.concat(
      parents.flatMap((dir) => PROJECT_SKILL_ROOTS.map((root) => path.join(dir, root))),
    );
  });

  const catalog = Effect.fn("ProviderSkillsService.catalog")(function* (
    input: ProviderSkillsListInput,
  ) {
    const provider = (yield* registry.getProviders).find((p) => p.instanceId === input.instanceId);
    if (!provider) return yield* reject("access_denied");
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.cwd);
    const records = yield* fs.readFileString(recordsFile).pipe(
      Effect.map((raw) => Option.getOrUndefined(decodeRecords(raw))),
      Effect.orElseSucceed(() => undefined),
    );
    const roots = yield* allowedRoots(input.cwd);
    return { provider, workspace, records, roots };
  });

  // Per-entry checks share the list or preview operation's span.
  const inspect = Effect.fnUntraced(function* (file: string, roots: readonly string[]) {
    if (!validPath(file) || !/^skill\.md$/i.test(path.basename(file))) return;
    const dir = path.dirname(file);
    const root = roots.find((r) => path.relative(r, path.dirname(dir)) === "");
    if (!root || path.basename(dir).startsWith(".")) return;
    const realRoot = yield* real(root);
    if (!realRoot || isUncPath(realRoot) || path.relative(realRoot, root) !== "") return;
    const activeDir = yield* stat(dir);
    const disabledDir = yield* stat(dir + suffix);
    const linked = activeDir?.type === "SymbolicLink" || disabledDir?.type === "SymbolicLink";
    const active = linked ? activeDir : yield* stat(file);
    const disabled = linked ? disabledDir : yield* stat(file + suffix);
    const expected = linked ? "SymbolicLink" : "File";
    if ((active && active.type !== expected) || (disabled && disabled.type !== expected)) return;
    const actualDir = linked && !active ? dir + suffix : dir;
    const realDir = yield* real(actualDir);
    if (
      !realDir ||
      !validPath(realDir) ||
      realDir === realRoot ||
      !isWithinRoot(path, realDir, realRoot)
    )
      return;
    const actual = linked
      ? path.join(actualDir, path.basename(file))
      : active
        ? file
        : file + suffix;
    if (linked && (yield* stat(actual))?.type !== "File") return;
    return { actual, active: !!active, disabled: !!disabled, realDir };
  });

  const describe = Effect.fnUntraced(function* (
    file: string,
    skill: DesktopManageSkillsSkill & { displayName?: string | undefined },
    roots: readonly string[],
    registered: boolean,
  ) {
    const state = yield* inspect(file, roots);
    if (!registered && (!state?.disabled || state.active || isProtectedSkillScope(skill.scope)))
      return;
    if (state && !state.active && !state.disabled) return;
    const manageable =
      !!state && state.active !== state.disabled && !isProtectedSkillScope(skill.scope);
    const actual = state?.actual ?? file;
    const info = validPath(actual) ? yield* stat(actual) : undefined;
    const enabled = !state?.disabled && skill.enabled !== false;
    const canToggle = manageable && (enabled || !!state?.disabled);
    const row: ProviderManagedSkillRow = {
      key: file,
      path: file,
      name: skill.name,
      scope: skill.scope?.trim() || "user",
      displayName: skill.displayName,
      description: skill.description,
      shortDescription: skill.shortDescription,
      enabled,
      manageable,
      canToggle,
      canTrash: manageable,
      canReveal: !!state,
      updatedAtMs: info ? (Option.getOrUndefined(info.mtime)?.getTime() ?? null) : null,
      ...(!canToggle ? { disabledReason: manageable ? "disabled_by_provider" : "read_only" } : {}),
    };
    return { row, actual, state };
  });

  const list = Effect.fn("ProviderSkillsService.list")(function* (input: ProviderSkillsListInput) {
    const { provider, workspace, records, roots } = yield* catalog(input);
    const skills = new Map(
      (workspace?.skills ?? provider.skills).map((skill) => [skill.path, skill]),
    );
    const paths = new Set([...skills.keys(), ...Object.keys(records ?? {})]);
    const entries = yield* Effect.forEach(
      paths,
      (file) => {
        const registered = skills.get(file);
        const skill = registered ?? records?.[file]?.skill;
        return skill?.name.trim() && file.trim()
          ? describe(file, skill, roots, !!registered)
          : Effect.undefined;
      },
      { concurrency: 12 },
    );
    const rows = entries.flatMap((entry) => (entry ? [entry.row] : []));
    rows.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
    return { skills: rows };
  });

  const resolve = Effect.fn("ProviderSkillsService.resolve")(function* (
    input: ProviderSkillsDetailInput,
  ) {
    const file = input.skillPath;
    const { provider, workspace, records, roots } = yield* catalog(input);
    const matches = (skill: ServerProviderSkill) => skill.path === file;
    const registered = workspace?.skills.find(matches) ?? provider.skills.find(matches);
    const skill = registered ?? records?.[file]?.skill;
    if (!skill?.name.trim() || !validPath(file) || !/^skill\.md$/i.test(path.basename(file)))
      return yield* reject("access_denied");
    const entry = yield* describe(file, skill, roots, !!registered);
    if (!entry) return yield* reject(registered ? "not_found" : "access_denied");
    const { actual, row, state } = entry;
    const dir = path.dirname(actual);
    const realDir = yield* real(dir);
    if (
      !realDir ||
      !validPath(realDir) ||
      (state ? state.realDir !== realDir : path.relative(dir, realDir) !== "")
    )
      return yield* reject("access_denied");
    const realFile = yield* real(actual);
    if (!realFile) return yield* reject("not_found");
    if (
      !validPath(realFile) ||
      !isWithinRoot(path, realFile, realDir) ||
      (yield* stat(realFile))?.type !== "File"
    )
      return yield* reject("access_denied");
    return { row, realDir, realFile };
  });

  const readText = Effect.fn("ProviderSkillsService.readText")(
    function* (file: string) {
      const before = yield* fs.lstat(file);
      if (before.type !== "File") return yield* reject("access_denied");
      const handle = yield* fs.open(file, { noFollow: path.sep === "/" });
      const info = yield* handle.stat;
      if (
        info.type !== "File" ||
        info.dev !== before.dev ||
        Option.getOrUndefined(info.ino) !== Option.getOrUndefined(before.ino) ||
        (yield* real(file)) !== file
      )
        return yield* reject("access_denied");
      if (Number(info.size) > limit) return yield* reject("too_large");
      const bytes = new Uint8Array(Number(info.size) + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = yield* handle.read(bytes.subarray(length));
        if (count === 0) break;
        length += count;
      }
      if (length === bytes.length) return yield* reject("too_large");
      const data = bytes.subarray(0, length);
      if (data.includes(0)) return yield* reject("binary_file");
      const content = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(data),
        catch: () =>
          new ProviderSkillsError({ reason: "binary_file", message: messages.binary_file }),
      });
      return { content, byteLength: length };
    },
    Effect.scoped,
    Effect.catchTags({ PlatformError: () => reject("read_failed") }),
  );

  const bundled = Effect.fn("ProviderSkillsService.bundled")(function* (root: string) {
    const files: string[] = [];
    let scanned = 0;
    const pending = [{ dir: root, prefix: "", depth: 0 }];
    while (pending.length && scanned < BUNDLED_SCAN_CAP) {
      const current = pending.pop()!;
      if ((yield* real(current.dir)) !== current.dir) continue;
      const entries = yield* fs
        .readDirectoryEntries(current.dir)
        .pipe(Effect.orElseSucceed(() => []));
      for (const entry of entries) {
        if (++scanned > BUNDLED_SCAN_CAP) break;
        if (isExcludedSkillEntry(entry.name) || !entry.name.trim()) continue;
        const relative = current.prefix + entry.name;
        if (entry.type === "Directory" && current.depth < BUNDLED_MAX_DEPTH) {
          pending.push({
            dir: path.join(current.dir, entry.name),
            prefix: relative + "/",
            depth: current.depth + 1,
          });
        } else if (entry.type === "File" && (current.prefix || !isSkillDocument(entry.name))) {
          files.push(relative);
        }
      }
    }
    return files.sort((a, b) => a.localeCompare(b)).slice(0, BUNDLED_FILES_LIMIT);
  });

  const detail = Effect.fn("ProviderSkillsService.detail")(function* (
    input: ProviderSkillsDetailInput,
  ) {
    const { row, realDir, realFile } = yield* resolve(input);
    const { content: rawContent } = yield* readText(realFile);
    const { bodyMarkdown, fallbackDescription } = parseSkillMarkdown(rawContent);
    return {
      name: row.name,
      displayName: row.displayName,
      agentId: input.instanceId,
      description: row.description || row.shortDescription || fallbackDescription,
      enabled: row.enabled,
      rawContent,
      bodyMarkdown,
      skillPath: row.path,
      skillDirPath: realDir,
      updatedAtMs: row.updatedAtMs,
      bundledFiles: yield* bundled(realDir),
      scopeLabel: row.scope,
      manageable: row.manageable,
    };
  });

  const readBundledFile = Effect.fn("ProviderSkillsService.readBundledFile")(function* (
    input: ProviderSkillsReadBundledFileInput,
  ) {
    const { relativePath } = input;
    const parts = relativePath.split(/[\\/]/);
    if (
      /^[\\/]|[:\0]/.test(relativePath) ||
      isSkillDocument(relativePath) ||
      hasDotDotSegment(relativePath) ||
      parts.some(
        (part) =>
          !part ||
          part === "." ||
          isExcludedSkillEntry(part) ||
          (path.sep === "\\" && /[. ]$/.test(part)),
      )
    )
      return yield* reject("invalid_path");
    const { realDir } = yield* resolve(input);
    const candidate = path.join(realDir, ...parts);
    const info = yield* stat(candidate);
    if (!info) return yield* reject("not_found");
    if (info.type !== "File") return yield* reject("access_denied");
    const realCandidate = yield* real(candidate);
    if (
      !realCandidate ||
      !validPath(realCandidate) ||
      !isWithinRoot(path, realCandidate, realDir) ||
      path.relative(candidate, realCandidate) !== ""
    )
      return yield* reject("access_denied");
    return { relativePath, truncated: false, ...(yield* readText(realCandidate)) };
  });

  return ProviderSkillsService.of({ list, detail, readBundledFile });
});

export const layer = Layer.effect(ProviderSkillsService, make);
