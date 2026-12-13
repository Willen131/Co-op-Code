// @effect-diagnostics nodeBuiltinImport:off - tests the same standalone script used by local and SSH hosts.
import { describe, expect, it } from "@effect/vitest";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import { pruneLocalDeviceTools, deviceToolMaintenanceScript } from "./deviceToolMaintenance.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

describe.each([false, true])("device tool cleanup, flat=%s", (flat) => {
  it("keeps every install without scanning processes", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "coop-tool-scan-"));
    try {
      for (const version of ["0.1.0", "0.2.0", "0.3.0"]) {
        const dir = flat
          ? NodePath.join(root, `expo-device-hub@${version}`)
          : NodePath.join(root, "expo-device-hub", version);
        await NodeFSP.mkdir(dir, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(dir, ".install-complete"), version);
      }
      await exec(process.execPath, [
        "-e",
        deviceToolMaintenanceScript +
          `
        require('node:child_process').spawnSync = () => { throw Error('unexpected process scan'); };
        pruneTools(${JSON.stringify(root)}, [['expo-device-hub', '0.3.0']], ${flat}).catch(() => process.exitCode = 1);
      `,
      ]);
      const parent = flat ? root : NodePath.join(root, "expo-device-hub");
      expect((await NodeFSP.readdir(parent)).length).toBe(3);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("does not prune before the required version has completed installation", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "coop-tool-cleanup-"));
    try {
      const dir = flat
        ? NodePath.join(root, "expo-device-hub@0.1.0")
        : NodePath.join(root, "expo-device-hub/0.1.0");
      await NodeFSP.mkdir(dir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(dir, ".install-complete"), "0.1.0");
      await exec(process.execPath, [
        "-e",
        deviceToolMaintenanceScript +
          `pruneTools(${JSON.stringify(root)}, [['expo-device-hub','0.6.0']], ${flat}).catch(() => process.exitCode = 1);`,
      ]);
      expect((await NodeFSP.stat(dir)).isDirectory()).toBe(true);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

it.effect("leaves installed device tools alone without a process runner", () =>
  pruneLocalDeviceTools("/tools", process.execPath, "hub"),
);

it.each([
  ["readdirSync", "EPERM"],
  ["readdirSync", "EACCES"],
  ["unlinkSync", "EPERM"],
  ["unlinkSync", "EACCES"],
  ["rmdirSync", "EACCES"],
])("reclaims a stale lock after transient %s failure with %s", async (method, code) => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "coop-tool-reclaim-"));
  try {
    const lock = NodePath.join(root, ".maintenance-lock");
    const stale = NodePath.join(lock, "stale-owner.json");
    await NodeFSP.mkdir(lock);
    await NodeFSP.writeFile(stale, JSON.stringify({ pid: 2147483647 }));
    const script =
      deviceToolMaintenanceScript +
      `
const method = ${JSON.stringify(method)};
const target = ${JSON.stringify(method === "unlinkSync" ? stale : lock)};
const original = maintenanceFs[method];
maintenanceFs[method] = (path, ...args) => {
  if (path !== target) return original(path, ...args);
  maintenanceFs[method] = original;
  throw Object.assign(Error('delete pending'), { code: ${JSON.stringify(code)} });
};
withToolMaintenance(${JSON.stringify(root)}, () => {
  if (maintenanceFs[method] !== original) throw Error('fault was not injected');
  console.log('acquired');
}).catch(error => { console.error(error); process.exitCode = 1; });`;
    const { stdout } = await exec(process.execPath, ["-e", script]);
    expect(stdout.trim()).toBe("acquired");
    expect(await NodeFSP.readdir(root)).toEqual([]);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});

it("serializes competing maintenance processes after reclaiming a stale lock", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "coop-tool-contention-"));
  try {
    const lock = NodePath.join(root, ".maintenance-lock");
    await NodeFSP.mkdir(lock);
    await NodeFSP.writeFile(
      NodePath.join(lock, "stale-owner.json"),
      JSON.stringify({ pid: 2147483647, identity: "dead" }),
    );
    const script =
      deviceToolMaintenanceScript +
      `
(async () => {
  const root = ${JSON.stringify(root)};
  const marker = maintenancePath.join(root, 'critical-section');
  for (let attempt = 0; attempt < 8; attempt++) await withToolMaintenance(root, () => {
    maintenanceFs.writeFileSync(marker, String(process.pid), { flag: 'wx' });
    for (let check = 0; check < 100; check++) {
      if (maintenanceFs.readFileSync(marker, 'utf8') !== String(process.pid)) throw Error('Overlapping maintenance');
    }
    maintenanceFs.unlinkSync(marker);
  });
})().catch(error => { console.error(error); process.exitCode = 1; });`;
    await Promise.all(Array.from({ length: 6 }, () => exec(process.execPath, ["-e", script])));
    await expect(NodeFSP.stat(lock)).rejects.toThrow();
    expect(await NodeFSP.readdir(root)).toEqual([]);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});
