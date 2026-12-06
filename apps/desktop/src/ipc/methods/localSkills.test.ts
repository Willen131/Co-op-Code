// @effect-diagnostics nodeBuiltinImport:off -- Exercises real filesystem links and atomic renames.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { expect, it } from "vite-plus/test";
import { createSkillManager } from "./localSkillFiles.ts";

it("restores disabled skills across threads and leaves linked skill targets intact", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "coop-skills-"));
  try {
    const cwd = NodePath.join(root, "workspace");
    const home = NodePath.join(root, "home");
    const skillDir = NodePath.join(home, ".agents", "skills", "linked");
    const target = NodePath.join(NodePath.dirname(skillDir), "shared");
    await NodeFSP.mkdir(NodePath.dirname(skillDir), { recursive: true });
    await NodeFSP.mkdir(target);
    await NodeFSP.mkdir(NodePath.join(cwd, ".git"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(target, "SKILL.md"), "original");
    await NodeFSP.symlink(target, skillDir, "junction");
    const registry = NodePath.join(root, "coop-managed-skills.json");
    await NodeFSP.writeFile(registry, "{invalid");
    const skill = { name: "linked", path: NodePath.join(skillDir, "SKILL.md") };
    const base = { environmentId: "local", cwd, skill };
    const manage = createSkillManager({
      home,
      stateDir: root,
      trash: (file) => NodeFSP.unlink(file),
    });
    await manage({ ...base, action: "disable", provider: "old-thread" });
    expect(await manage({ ...base, action: "list", provider: "new-agent" })).toMatchObject([
      { enabled: false },
    ]);
    await manage({ ...base, action: "enable" });
    expect(JSON.parse(await NodeFSP.readFile(registry, "utf8"))).toEqual({});
    await manage({ ...base, action: "disable" });
    await manage({ ...base, action: "trash" });
    expect(JSON.parse(await NodeFSP.readFile(registry, "utf8"))).toEqual({});
    expect(await NodeFSP.readFile(NodePath.join(target, "SKILL.md"), "utf8")).toBe("original");
    const outside = NodePath.join(root, ".agents", "skills", "outside", "SKILL.md");
    await NodeFSP.mkdir(NodePath.dirname(outside), { recursive: true });
    await NodeFSP.writeFile(outside, "private");
    await NodeFSP.symlink(NodePath.dirname(outside), skillDir, "junction");
    await expect(manage({ ...base, action: "disable" })).rejects.toThrow();
    expect(await NodeFSP.readFile(outside, "utf8")).toBe("private");
    await expect(
      manage({ ...base, action: "disable", skill: { name: "outside", path: outside } }),
    ).rejects.toThrow();
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});
