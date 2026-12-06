// @effect-diagnostics nodeBuiltinImport:off -- Write executable fixtures for subprocess tests.
import * as HostProcess from "@coop-code/shared/HostProcess";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export function writeNodeCli(options: { directory: string; name: string; source: string }) {
  const { directory, name, source } = options;
  NodeFS.mkdirSync(directory, { recursive: true });
  const script = NodePath.join(directory, name + ".mjs");
  NodeFS.writeFileSync(script, source);
  if (HostProcess.Platform.defaultValue() === "win32") {
    // The production pnpm shim resolver starts the adjacent Node script with an argv array.
    const launcher = NodePath.join(directory, name + ".cmd");
    NodeFS.writeFileSync(launcher, `@echo off\r\nnode "%~dp0\\${name}.mjs" %*\r\n`);
    return launcher;
  }
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const launcher = NodePath.join(directory, name);
  NodeFS.writeFileSync(
    launcher,
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`,
    {
      mode: 0o755,
    },
  );
  return launcher;
}
