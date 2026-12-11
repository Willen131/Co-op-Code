// @effect-diagnostics nodeBuiltinImport:off - probes speak raw node:http and node:net against real loopback sockets.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as Option from "effect/Option";

import {
  answersOnLoopback,
  keepsRunningServer,
  pickAvailablePort,
  probe,
  readUpdateMarkerRemainingWait,
} from "./sshHelper.ts";

const runtime = (fields: Record<string, unknown>) =>
  JSON.stringify({ version: 1, pid: 42, port: 3773, ...fields });

it("keeps a same-or-newer server and replaces an older or unidentified one", () => {
  assert.isTrue(keepsRunningServer(runtime({ serverVersion: "0.1.6" }), 42, "0.1.6"));
  assert.isTrue(
    keepsRunningServer(runtime({ serverVersion: "0.1.7-nightly.20261102.4080" }), 42, "0.1.6"),
  );
  assert.isFalse(
    keepsRunningServer(runtime({ serverVersion: "0.1.7-nightly.20261102.4080" }), 42, "0.1.7"),
  );
  assert.isFalse(keepsRunningServer(runtime({ serverVersion: "0.1.5" }), 42, "0.1.6"));
  assert.isFalse(keepsRunningServer(runtime({ serverVersion: "0.1.6" }), 7, "0.1.6"));
  assert.isFalse(keepsRunningServer(runtime({}), 42, "0.1.6"));
  assert.isFalse(keepsRunningServer(runtime({ serverVersion: "latest" }), 42, "0.1.6"));
  assert.isFalse(keepsRunningServer("", 42, "0.1.6"));
});

it("treats a response cut off mid-body as not ready and a 200 as ready", async () => {
  const truncated = NodeHttp.createServer((_request, response) => {
    response.writeHead(200);
    response.write("partial", () => response.socket?.destroy());
  });
  const ok = NodeHttp.createServer((_request, response) => {
    response.writeHead(200);
    response.end("ok");
  });
  await Promise.all([
    new Promise<void>((resolve) => truncated.listen(0, "127.0.0.1", resolve)),
    new Promise<void>((resolve) => ok.listen(0, "127.0.0.1", resolve)),
  ]);
  try {
    const truncatedPort = (truncated.address() as NodeNet.AddressInfo).port;
    const okPort = (ok.address() as NodeNet.AddressInfo).port;
    assert.strictEqual(await probe(truncatedPort, 500), "not-ready");
    assert.strictEqual(await probe(okPort, 500), "ready");
  } finally {
    truncated.close();
    ok.close();
  }
});

it("skips ports already answering on loopback when picking a port", async () => {
  const occupied = NodeNet.createServer();
  await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-ssh-helper-"));
  const portFile = NodePath.join(dir, "port");
  try {
    const occupiedPort = (occupied.address() as NodeNet.AddressInfo).port;
    NodeFS.writeFileSync(portFile, String(occupiedPort), "utf8");
    assert.isTrue(await answersOnLoopback(occupiedPort));
    const picked = await pickAvailablePort(portFile, occupiedPort, 20);
    assert.isDefined(picked);
    assert.notStrictEqual(picked, occupiedPort);
    assert.isAtLeast(picked!, occupiedPort + 1);
  } finally {
    occupied.close();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

it("caps valid desktop update marker wait at TTL and ignores expired markers", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "coop-update-marker-"));
  const markerFile = NodePath.join(dir, "marker.json");
  try {
    assert.isTrue(Option.isNone(readUpdateMarkerRemainingWait(markerFile, 1_000)));
    NodeFS.writeFileSync(
      markerFile,
      JSON.stringify({ startedAt: 1_000, expiresAt: 500_000 }),
      "utf8",
    );
    assert.deepStrictEqual(readUpdateMarkerRemainingWait(markerFile, 2_000), Option.some(60_000));
    assert.isTrue(Option.isNone(readUpdateMarkerRemainingWait(markerFile, 600_000)));
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
