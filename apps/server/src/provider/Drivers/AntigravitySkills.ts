import type { ServerProviderSkill } from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { parse as parseYamlDocument } from "yaml";

/** Match Python os.path.expanduser: USERPROFILE, then HOMEDRIVE+HOMEPATH on Windows; HOME elsewhere. */
export function resolveAntigravityUserHome(
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  home: string,
): string {
  if (platform === "win32") {
    if (environment.USERPROFILE) return environment.USERPROFILE;
    if (environment.HOMEDRIVE && environment.HOMEPATH) {
      return `${environment.HOMEDRIVE}${environment.HOMEPATH}`;
    }
    return home;
  }
  return environment.HOME || home;
}

export const agentsSkillSlot = "coop-user-agents-skills";

export function normalizeAntigravityPath(value: string, windows: boolean) {
  return windows
    ? value
        .replaceAll("/", "\\")
        .replace(/^\\\\\?\\UNC\\/i, "\\\\")
        .replace(/^\\\\\?\\/, "")
        .replace(/(?<!:)\\+$/, "")
        .toLowerCase()
    : value;
}

export function antigravityUserSkillDirectories(
  path: Path.Path,
  geminiHome: string,
): readonly [configSkills: string, cliSkills: string] {
  return [
    path.join(geminiHome, "config", "skills"),
    path.join(geminiHome, "antigravity-cli", "skills"),
  ];
}

const MAX_SKILL_BYTES = 1_000_000;
const MAX_SCAN_BYTES = 8_000_000;
const MAX_SCAN_ENTRIES = 10_000;
// Typical frontmatter fits in one chunk, so most skills cost about this much of the scan budget.
const SKILL_READ_CHUNK_BYTES = 1024;

const SkillFrontmatter = Schema.Struct({
  name: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeSkillFrontmatter = Schema.decodeUnknownSync(SkillFrontmatter);
const decodePluginPreferences = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      plugins: Schema.optional(
        Schema.Record(Schema.String, Schema.Struct({ enabled: Schema.optional(Schema.Boolean) })),
      ),
    }),
  ),
);

export class AntigravitySkillsProbeError extends Schema.TaggedError<AntigravitySkillsProbeError>()(
  "AntigravitySkillsProbeError",
  {
    reason: Schema.Literals(["scan-budget-exhausted", "filesystem-error"]),
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason === "scan-budget-exhausted"
      ? `Antigravity skill discovery exceeded its scan limit at '${this.path}'.`
      : `Antigravity could not read skills at '${this.path}'.`;
  }
}

interface ScanBudget {
  remainingBytes: number;
  remainingEntries: number;
}

const readIfPresent = <A, R>(
  effect: Effect.Effect<A, PlatformError.PlatformError, R>,
  path: string,
) =>
  effect.pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.undefined
          : Effect.fail(
              new AntigravitySkillsProbeError({ reason: "filesystem-error", path, cause }),
            ),
    }),
  );

export const canonicalSkillDirectory = Effect.fn("canonicalSkillDirectory")(function* (
  home: string,
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const real = yield* readIfPresent(fs.realPath(directory), directory);
  if (!real) return undefined;
  const base = yield* readIfPresent(fs.realPath(home), home);
  if (!base) return undefined;
  const expected = path.join(base, path.relative(home, directory));
  const windows = path.sep === "\\";
  // A profile link resolves to an independently authorized user root. Never authorize its target here.
  if (normalizeAntigravityPath(real, windows) !== normalizeAntigravityPath(expected, windows)) {
    return undefined;
  }
  return (yield* readIfPresent(fs.stat(real), real))?.type === "Directory" ? real : undefined;
});

export const antigravityPluginSkills = Effect.fn("antigravityPluginSkills")(function* (
  homes: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const disabled = new Set<string>();
  const key = (name: string) => normalizeAntigravityPath(name, path.sep === "\\");
  const plugins: Array<{ home: string; name: string; directory: string }> = [];
  for (const home of homes) {
    const root = path.join(home, "config", "plugins");
    const entries = yield* readIfPresent(fs.readDirectory(root), root);
    if (!entries) continue;
    if (entries.length > MAX_SCAN_ENTRIES) {
      return yield* new AntigravitySkillsProbeError({
        reason: "scan-budget-exhausted",
        path: root,
      });
    }
    for (const name of entries.toSorted()) {
      if (key(name) === agentsSkillSlot) continue;
      const parent = path.join(root, name);
      if ((yield* readIfPresent(fs.stat(parent), parent))?.type !== "Directory") continue;
      plugins.push({ home, name, directory: path.join(parent, "skills") });
    }
  }
  if (!plugins.length) return [];
  for (const home of homes) {
    const config = path.join(home, "config", "config.json");
    const info = yield* readIfPresent(fs.stat(config), config);
    if (!info) continue;
    if (info.size > BigInt(MAX_SKILL_BYTES)) {
      return yield* new AntigravitySkillsProbeError({
        reason: "scan-budget-exhausted",
        path: config,
      });
    }
    const preferences = decodePluginPreferences(
      yield* readIfPresent(fs.readFileString(config), config),
    );
    if (preferences._tag === "None") return [];
    for (const [name, plugin] of Object.entries(preferences.value.plugins ?? {})) {
      if (plugin.enabled === false) disabled.add(key(name));
    }
  }
  return plugins.filter(({ name }) => !disabled.has(key(name)));
});

export const antigravitySkillRoots = Effect.fn("antigravitySkillRoots")(function* (input: {
  readonly userHome?: string | undefined;
  readonly profileDirectory?: string | undefined;
}) {
  const path = yield* Path.Path;
  const user = input.userHome;
  const profile = input.profileDirectory;
  const gemini = user && path.join(user, ".gemini");
  const homes = [gemini, profile].filter((home): home is string => !!home);
  const plugins = yield* antigravityPluginSkills(homes);
  const roots: Array<{ directory: string; scope: string; home: string }> = [];
  for (const home of homes) {
    for (const directory of antigravityUserSkillDirectories(path, home)) {
      roots.push({ home, directory, scope: "user" });
    }
    if (home === gemini && user) {
      roots.push({ home: user, directory: path.join(user, ".agents", "skills"), scope: "user" });
    }
  }
  for (const plugin of plugins) roots.push({ ...plugin, scope: "user" });
  for (const home of homes) {
    for (const runtime of home === profile ? ["antigravity", "antigravity-acp"] : ["antigravity"]) {
      roots.push({
        home,
        directory: path.join(home, runtime, "builtin", "skills"),
        scope: "builtin",
      });
    }
  }
  const verified = [];
  for (const { home, directory, scope } of roots) {
    const real = yield* canonicalSkillDirectory(home === gemini && user ? user : home, directory);
    if (real) verified.push({ directory, scope, real });
  }
  return verified;
});

function parseSkillFrontmatter(contents: string, fileName: string) {
  const start = contents.indexOf("---");
  if (start === -1) return undefined;
  const end = contents.indexOf("---", start + 3);
  if (end === -1) return undefined;
  try {
    const frontmatter = decodeSkillFrontmatter(
      parseYamlDocument(contents.slice(start + 3, end).trim()) ?? {},
    );
    const name = frontmatter.name || fileName.slice(0, -3);
    const description = frontmatter.description?.trim();
    // Native names are not trimmed. Do not rename one to fit the picker contract.
    if (!name || name !== name.trim()) return undefined;
    return { name, ...(description ? { description } : {}) };
  } catch {
    return undefined;
  }
}

/** The native loader orders child paths with Go's URL.EscapedPath encoding. */
function skillPathSortKey(entry: string) {
  return encodeURI(entry).replace(
    /[!'()*?#]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

const DASH = 0x2d;

/** Finds the byte offset after the second `---`, as parseSkillFrontmatter's indexOf calls do. */
function makeFrontmatterEndFinder() {
  let bytesSeen = 0;
  let dashes = 0;
  let markers = 0;
  return (chunk: Uint8Array) => {
    for (const byte of chunk) {
      bytesSeen += 1;
      dashes = byte === DASH ? dashes + 1 : 0;
      if (dashes === 3) {
        dashes = 0;
        markers += 1;
        if (markers === 2) return bytesSeen;
      }
    }
    return undefined;
  };
}

/** Reads through the frontmatter only, so skill bodies do not spend the scan budget. */
const readSkillFrontmatter = Effect.fn("readAntigravitySkill")(function* (
  skillPath: string,
  budget: ScanBudget,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* readIfPresent(fileSystem.stat(skillPath), skillPath);
  if (info?.type !== "File") return undefined;

  const byteLimit = Math.min(MAX_SKILL_BYTES, budget.remainingBytes);
  const findFrontmatterEnd = makeFrontmatterEndFinder();
  let frontmatterEnd: number | undefined;
  const chunks = yield* readIfPresent(
    fileSystem
      .stream(skillPath, { bytesToRead: byteLimit + 1, chunkSize: SKILL_READ_CHUNK_BYTES })
      .pipe(
        Stream.takeUntil((chunk) => (frontmatterEnd = findFrontmatterEnd(chunk)) !== undefined),
        Stream.runCollect,
      ),
    skillPath,
  );
  if (chunks === undefined) return undefined;
  const bytes = Buffer.concat(chunks);
  budget.remainingBytes -= bytes.byteLength;
  if ((frontmatterEnd ?? bytes.byteLength) > byteLimit) {
    return yield* new AntigravitySkillsProbeError({
      reason: "scan-budget-exhausted",
      path: skillPath,
    });
  }
  return bytes.toString("utf8", 0, frontmatterEnd);
});

/** Keep read errors typed so workspace snapshots cannot cache partial results. */
export const discoverAntigravitySkills = Effect.fn("discoverAntigravitySkills")(function* (input: {
  readonly cwd: string;
  readonly userHome: string;
  /** The instance's GEMINI_HOME, where agy loads plugins from. */
  readonly profileDirectory: string;
}): Effect.fn.Return<
  ReadonlyArray<ServerProviderSkill>,
  AntigravitySkillsProbeError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const roots = [
    ...[".gemini", ".agents", ".agent"].map((name) => ({
      directory: path.resolve(input.cwd, name, "skills"),
      scope: "project",
      real: undefined,
    })),
    ...(yield* antigravitySkillRoots(input)),
  ];
  const budget: ScanBudget = {
    remainingBytes: MAX_SCAN_BYTES,
    remainingEntries: MAX_SCAN_ENTRIES,
  };
  const skillsByName = new Map<string, ServerProviderSkill>();

  const scanDirectory = Effect.fn("scanAntigravitySkillDirectory")(function* (
    directory: string,
    scope: string,
    scanChildren: boolean,
  ): Effect.fn.Return<void, AntigravitySkillsProbeError, FileSystem.FileSystem> {
    const info = yield* readIfPresent(fileSystem.stat(directory), directory);
    if (info?.type !== "Directory") return;
    const entries = yield* readIfPresent(fileSystem.readDirectory(directory), directory);
    if (entries === undefined) return;
    if (entries.length > budget.remainingEntries) {
      return yield* new AntigravitySkillsProbeError({
        reason: "scan-budget-exhausted",
        path: directory,
      });
    }
    budget.remainingEntries -= entries.length;

    const sortedEntries = entries.toSorted();
    const skillFileName = sortedEntries.find((entry) => entry.toLowerCase() === "skill.md");
    if (skillFileName !== undefined) {
      if (!skillFileName.endsWith(".md")) return;
      const skillPath = path.join(directory, skillFileName);
      const contents = yield* readSkillFrontmatter(skillPath, budget);
      if (contents === undefined) return;
      const skill = parseSkillFrontmatter(contents, skillFileName);
      if (!skill || skillsByName.has(skill.name)) return;
      skillsByName.set(skill.name, {
        ...skill,
        path: skillPath,
        scope,
        enabled: true,
      });
      return;
    }
    if (scanChildren) {
      const children = sortedEntries
        .map((entry) => ({ entry, sortKey: skillPathSortKey(entry) }))
        .sort((left, right) =>
          left.sortKey < right.sortKey ? -1 : left.sortKey > right.sortKey ? 1 : 0,
        );
      for (const { entry } of children) {
        yield* scanDirectory(path.join(directory, entry), scope, false);
      }
    }
  });

  const seen = new Set<string>();
  for (const root of roots) {
    const real =
      root.real ?? (yield* readIfPresent(fileSystem.realPath(root.directory), root.directory));
    if (!real) continue;
    const key = normalizeAntigravityPath(real, path.sep === "\\");
    if (seen.has(key)) continue;
    seen.add(key);
    yield* scanDirectory(root.directory, root.scope, true);
  }
  return [...skillsByName.values()].sort((left, right) => left.name.localeCompare(right.name));
});
