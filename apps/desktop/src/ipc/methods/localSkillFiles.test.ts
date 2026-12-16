// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { symlinksSupported } from "@coop-code/shared/testing/symlinks";

import { createSkillManager } from "./localSkillFiles.ts";

describe("createSkillManager", () => {
  const tempDirs: Array<string> = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
    );
  });

  const makeTempDir = async (prefix: string) => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
    const real = await NodeFSP.realpath(dir);
    tempDirs.push(real);
    return real;
  };

  it("ignores UNC cwd and rejects UNC skill paths", async () => {
    const home = await makeTempDir("coop-skills-home-");
    const stateDir = await makeTempDir("coop-skills-state-");
    const manager = createSkillManager({
      home,
      stateDir,
      trash: async () => {},
    });

    const result = await manager({
      environmentId: "env-1",
      action: "list",
      cwd: "\\\\attacker.test\\share\\project",
      skills: [
        {
          name: "remote",
          path: "\\\\attacker.test\\share\\project\\.agents\\skills\\remote\\SKILL.md",
          scope: "project",
        },
      ],
    });

    expect(result).toEqual([
      expect.objectContaining({
        name: "remote",
        manageable: false,
      }),
    ]);
  });

  it.skipIf(!symlinksSupported)(
    "rejects symlinked skill directories that escape the skills root",
    async () => {
      const home = await makeTempDir("coop-skills-home-");
      const stateDir = await makeTempDir("coop-skills-state-");
      const outside = await makeTempDir("coop-skills-outside-");
      const skillsRoot = NodePath.join(home, ".agents", "skills");
      await NodeFSP.mkdir(skillsRoot, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(outside, "SKILL.md"), "# escaped\n");
      NodeFS.symlinkSync(outside, NodePath.join(skillsRoot, "escaped"), "dir");

      const manager = createSkillManager({
        home,
        stateDir,
        trash: async () => {},
      });

      const escapedPath = NodePath.join(skillsRoot, "escaped", "SKILL.md");
      const result = await manager({
        environmentId: "env-1",
        action: "list",
        cwd: home,
        skills: [{ name: "escaped", path: escapedPath, scope: "user" }],
      });

      expect(result).toEqual([
        expect.objectContaining({
          name: "escaped",
          manageable: false,
        }),
      ]);

      const detail = await manager({
        environmentId: "env-1",
        action: "detail",
        cwd: home,
        skill: { name: "escaped", path: escapedPath, scope: "user" },
      });
      expect(detail).toBeNull();

      const revealed = await manager({
        environmentId: "env-1",
        action: "reveal",
        cwd: home,
        skill: { name: "escaped", path: escapedPath, scope: "user" },
      });
      expect(revealed).toBe(false);
    },
  );

  it("reads skill detail with stripped frontmatter, bundled files, and updatedAtMs", async () => {
    const home = await makeTempDir("coop-skills-home-");
    const stateDir = await makeTempDir("coop-skills-state-");
    const skillDir = NodePath.join(home, ".agents", "skills", "demo");
    await NodeFSP.mkdir(NodePath.join(skillDir, "scripts"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(skillDir, ".git"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(skillDir, "node_modules", "pkg"), { recursive: true });

    const skillFile = NodePath.join(skillDir, "SKILL.md");
    const rawContent =
      '---\nname: demo\ndescription: "Frontmatter desc"\n---\n\n# Demo Skill\nBody text.\n';
    await NodeFSP.writeFile(skillFile, rawContent, "utf8");
    await NodeFSP.writeFile(NodePath.join(skillDir, "README.md"), "readme", "utf8");
    await NodeFSP.writeFile(NodePath.join(skillDir, "scripts", "run.sh"), "echo hi", "utf8");
    await NodeFSP.writeFile(
      NodePath.join(skillDir, ".git", "HEAD"),
      "ref: refs/heads/main",
      "utf8",
    );
    await NodeFSP.writeFile(NodePath.join(skillDir, "node_modules", "pkg", "index.js"), "", "utf8");

    const manager = createSkillManager({ home, stateDir, trash: async () => {} });
    const listResult = await manager({
      environmentId: "env-1",
      action: "list",
      cwd: home,
      skills: [{ name: "demo", path: skillFile, scope: "user" }],
    });
    expect(listResult).toEqual([
      expect.objectContaining({
        name: "demo",
        updatedAtMs: expect.any(Number),
      }),
    ]);

    const detail = await manager({
      environmentId: "env-1",
      action: "detail",
      cwd: home,
      provider: "codex",
      skill: { name: "demo", path: skillFile, scope: "system" },
    });
    expect(detail).toEqual({
      name: "demo",
      agentId: "codex",
      description: "Frontmatter desc",
      enabled: true,
      rawContent,
      bodyMarkdown: "# Demo Skill\nBody text.\n",
      skillDirPath: skillDir,
      updatedAtMs: expect.any(Number),
      bundledFiles: ["README.md", "scripts/run.sh"],
      scopeLabel: "system",
    });
  });

  it("reads detail and reveals disabled skills", async () => {
    const home = await makeTempDir("coop-skills-home-");
    const stateDir = await makeTempDir("coop-skills-state-");
    const skillDir = NodePath.join(home, ".agents", "skills", "paused");
    await NodeFSP.mkdir(skillDir, { recursive: true });
    const skillFile = NodePath.join(skillDir, "SKILL.md");
    const disabledFile = `${skillFile}.coop-disabled`;
    await NodeFSP.writeFile(disabledFile, "# Paused\nDisabled body.\n", "utf8");
    await NodeFSP.writeFile(NodePath.join(skillDir, "notes.txt"), "note", "utf8");

    const reveal = vi.fn();
    const manager = createSkillManager({ home, stateDir, trash: async () => {}, reveal });

    const detail = await manager({
      environmentId: "env-1",
      action: "detail",
      cwd: home,
      skill: { name: "paused", path: skillFile, description: "Paused desc", scope: "user" },
    });
    expect(detail).toEqual({
      name: "paused",
      description: "Paused desc",
      enabled: false,
      rawContent: "# Paused\nDisabled body.\n",
      bodyMarkdown: "# Paused\nDisabled body.\n",
      skillDirPath: skillDir,
      updatedAtMs: expect.any(Number),
      bundledFiles: ["notes.txt"],
      scopeLabel: "user",
    });

    const revealed = await manager({
      environmentId: "env-1",
      action: "reveal",
      cwd: home,
      skill: { name: "paused", path: skillFile, scope: "user" },
    });
    expect(revealed).toBe(true);
    expect(reveal).toHaveBeenCalledWith(disabledFile);
  });

  it("rejects traversal, UNC, and outside-root paths for detail and reveal, and reveals valid skills", async () => {
    const home = await makeTempDir("coop-skills-home-");
    const stateDir = await makeTempDir("coop-skills-state-");
    const outside = await makeTempDir("coop-skills-outside-");
    const validDir = NodePath.join(home, ".agents", "skills", "valid");
    await NodeFSP.mkdir(validDir, { recursive: true });
    const validFile = NodePath.join(validDir, "SKILL.md");
    await NodeFSP.writeFile(validFile, "# Valid\n", "utf8");
    const outsideFile = NodePath.join(outside, "SKILL.md");
    await NodeFSP.writeFile(outsideFile, "# Secret\n", "utf8");

    const reveal = vi.fn();
    const manager = createSkillManager({ home, stateDir, trash: async () => {}, reveal });

    const invalidPaths = [
      validDir + "/../valid/SKILL.md",
      "/\\attacker.test/share/.agents/skills/remote/SKILL.md",
      NodePath.join(home, ".agents", "skills", "..", "outside", "SKILL.md"),
      "\\\\attacker.test\\share\\.agents\\skills\\remote\\SKILL.md",
      outsideFile,
    ];
    for (const badPath of invalidPaths) {
      expect(
        await manager({
          environmentId: "env-1",
          action: "detail",
          cwd: home,
          skill: { name: "bad", path: badPath, scope: "user" },
        }),
      ).toBeNull();
      expect(
        await manager({
          environmentId: "env-1",
          action: "reveal",
          cwd: home,
          skill: { name: "bad", path: badPath, scope: "user" },
        }),
      ).toBe(false);
    }
    expect(reveal).not.toHaveBeenCalled();

    const revealed = await manager({
      environmentId: "env-1",
      action: "reveal",
      cwd: home,
      skill: { name: "valid", path: validFile, scope: "system" },
    });
    expect(revealed).toBe(true);
    expect(reveal).toHaveBeenCalledWith(validFile);
  });
});
