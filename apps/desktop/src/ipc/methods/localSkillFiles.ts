// @effect-diagnostics nodeBuiltinImport:off -- Desktop skill management operates on local files.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { BrowserWindow } from "electron";
import { msg } from "gt-i18n";
import { m } from "../../i18n/messages.ts";
import {
  DesktopManageSkillsSkill,
  type DesktopManagedSkillRow,
  type DesktopManageSkillsRequest,
} from "@coop-code/contracts";
import * as Schema from "effect/Schema";

export function createSkillManager({
  home,
  stateDir,
  trash,
  confirm = async () => true,
}: {
  home: string;
  stateDir: string;
  trash: (file: string) => Promise<void>;
  confirm?: (
    owner: BrowserWindow | undefined,
    skill: DesktopManageSkillsSkill,
    file: string,
  ) => Promise<boolean>;
}) {
  const registry = NodePath.join(stateDir, "coop-managed-skills.json");
  const suffix = ".coop-disabled";
  let queue = Promise.resolve();
  const homeRoots = [
    ".codex/skills",
    ".claude/skills",
    ".agents/skills",
    ".gemini/skills",
    ".gemini/config/skills",
    ".gemini/antigravity-cli/skills",
    ".config/opencode/skills",
    ".opencode/skills",
    ".cursor/skills",
    ".claw/skills",
    ".factory/skills",
  ];
  const projectRoots = [
    ".codex/skills",
    ".claude/skills",
    ".agents/skills",
    ".gemini/skills",
    ".agent/skills",
    ".opencode/skills",
    ".cursor/skills",
    ".claw/skills",
    ".factory/skills",
  ];

  const stat = async (file: string) => {
    try {
      return await NodeFSP.lstat(file);
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
      throw error;
    }
  };
  const recordsSchema = Schema.Record(
    Schema.String,
    Schema.Struct({
      provider: Schema.optional(Schema.NullOr(Schema.String)),
      skill: DesktopManageSkillsSkill,
    }),
  );
  type Records = Record<string, (typeof recordsSchema.Type)[string]>;
  async function readRegistry(): Promise<Records> {
    if (!(await stat(registry))) return {};
    const content = await NodeFSP.readFile(registry, "utf8");
    try {
      return Schema.decodeSync(Schema.fromJsonString(recordsSchema))(content);
    } catch {
      process.emitWarning("Invalid managed skill registry at " + registry);
      return {};
    }
  }
  async function save(records: Records) {
    const temp = registry + ".tmp";
    await NodeFSP.mkdir(stateDir, { recursive: true });
    await NodeFSP.writeFile(temp, JSON.stringify(records), "utf8");
    try {
      await NodeFSP.rename(temp, registry);
    } finally {
      await NodeFSP.rm(temp, { force: true });
    }
  }
  const isUncPath = (value: string) => value.startsWith("\\\\") || value.startsWith("//");
  const isWithinRoot = (candidate: string, root: string) => {
    const relative = NodePath.relative(root, candidate);
    return (
      relative === "" ||
      (relative !== ".." &&
        !relative.startsWith(`..${NodePath.sep}`) &&
        !NodePath.isAbsolute(relative))
    );
  };
  async function allowedRoots(cwd: string) {
    const roots = homeRoots.map((root) => NodePath.join(home, root));
    if (
      isUncPath(cwd) ||
      !NodePath.isAbsolute(cwd) ||
      NodePath.resolve(cwd) === NodePath.parse(cwd).root
    )
      return roots;
    const project = NodePath.resolve(cwd);
    const parents = [project];
    for (let dir = project; dir !== NodePath.dirname(dir); dir = NodePath.dirname(dir)) {
      if (await stat(NodePath.join(dir, ".git"))) {
        for (let child = project; child !== dir;) {
          child = NodePath.dirname(child);
          parents.push(child);
        }
        break;
      }
      if (dir === home) break;
    }
    return roots.concat(parents.flatMap((dir) => projectRoots.map((r) => NodePath.join(dir, r))));
  }
  async function inspect(file: string, roots: string[]) {
    if (
      isUncPath(file) ||
      !NodePath.isAbsolute(file) ||
      file.split(/[\\/]/).includes("..") ||
      !/^skill\.md$/i.test(NodePath.basename(file))
    )
      return null;
    const dir = NodePath.dirname(file);
    const root = roots.find((r) => NodePath.relative(r, NodePath.dirname(dir)) === "");
    if (!root || NodePath.basename(dir).startsWith(".") || !(await stat(root))) return null;
    const realRoot = await NodeFSP.realpath(root);
    if (NodePath.relative(realRoot, root) !== "") return null;
    const linked =
      (await stat(dir))?.isSymbolicLink() || (await stat(dir + suffix))?.isSymbolicLink();
    const target = linked ? dir : file;
    const active = await stat(target);
    const disabled = await stat(target + suffix);
    if (
      linked &&
      ((active && !active.isSymbolicLink()) || (disabled && !disabled.isSymbolicLink()))
    )
      return null;
    if (linked) {
      const linkPath = active ? dir : dir + suffix;
      const realLink = await NodeFSP.realpath(linkPath).catch(() => null);
      if (!realLink || isUncPath(realLink) || !isWithinRoot(realLink, realRoot)) return null;
      if (!(await stat(NodePath.join(linkPath, NodePath.basename(file))))?.isFile()) return null;
    }
    if (!linked) {
      if ((active && !active.isFile()) || (disabled && !disabled.isFile())) return null;
      const realDir = await NodeFSP.realpath(dir).catch(() => null);
      if (!realDir || !isWithinRoot(realDir, realRoot)) return null;
      if (active) {
        const realActive = await NodeFSP.realpath(target).catch(() => null);
        if (!realActive || !isWithinRoot(realActive, realRoot)) return null;
      }
      if (disabled) {
        const realDisabled = await NodeFSP.realpath(target + suffix).catch(() => null);
        if (!realDisabled || !isWithinRoot(realDisabled, realRoot)) return null;
      }
    }
    return { target, active: !!active, disabled: !!disabled };
  }
  async function manage(
    { action, cwd, provider, skills, skill }: DesktopManageSkillsRequest,
    owner?: BrowserWindow,
  ) {
    const roots = await allowedRoots(cwd);
    const records = await readRegistry();
    const protectedScope = (s: DesktopManageSkillsSkill) =>
      /^(system|plugin|app|builtin|admin|managed)$/i.test(s.scope ?? "");
    if (action === "list") {
      const rows = new Map<string, DesktopManagedSkillRow>();
      const entries = [
        ...(skills ?? []).slice(0, 1500).map((s) => ({ s, registered: false })),
        ...Object.entries(records).map(([file, record]) => ({
          s: { ...record.skill, path: file },
          registered: true,
        })),
      ];
      for (let i = 0; i < entries.length; i += 12) {
        const batch = await Promise.all(
          entries.slice(i, i + 12).map(async ({ s, registered }) => {
            const file = s.path ?? "";
            const state = protectedScope(s) ? null : await inspect(file, roots);
            if (registered && (!state?.disabled || state.active)) return null;
            if (state && !state.active && !state.disabled) return null;
            const manageable = !!state && state.active !== state.disabled;
            const enabled = state?.disabled ? false : s.enabled !== false;
            return {
              name: s.name,
              path: file,
              description: s.shortDescription || s.description || "",
              enabled,
              scope: s.scope ?? "",
              manageable,
              canToggle: manageable && (enabled || !!state?.disabled),
            };
          }),
        );
        for (const row of batch) if (row) rows.set(row.path || row.name, row);
      }
      return [...rows.values()];
    }
    const file = skill?.path;
    const state = file && skill && !protectedScope(skill) ? await inspect(file, roots) : null;
    if (!file || !skill || !state || state.active === state.disabled)
      throw new Error(m(msg("The skill file changed. Refresh and try again.")));
    const from = state.active ? state.target : state.target + suffix;
    if (action === "trash") {
      if (!(await confirm(owner, skill, from))) return false;
      const current = await inspect(file, roots);
      if (
        current?.target !== state.target ||
        current.active !== state.active ||
        current.disabled !== state.disabled
      )
        throw new Error(m(msg("The skill file changed. Refresh and try again.")));
      await trash(from);
      delete records[file];
      await save(records);
    } else {
      if ((action === "disable") !== state.active)
        throw new Error(m(msg("The skill file changed. Refresh and try again.")));
      const to = state.active ? state.target + suffix : state.target;
      await NodeFSP.rename(from, to);
      if (state.active) records[file] = { provider, skill };
      else delete records[file];
      try {
        await save(records);
      } catch (error) {
        await NodeFSP.rename(to, from);
        throw error;
      }
    }
    return true;
  }
  return (request: DesktopManageSkillsRequest, owner?: BrowserWindow) => {
    const next = queue.then(() => manage(request, owner));
    queue = next.then(
      () => {},
      () => {},
    );
    return next;
  };
}
