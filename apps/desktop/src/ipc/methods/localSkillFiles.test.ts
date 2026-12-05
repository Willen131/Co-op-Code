// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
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
    },
  );
});
