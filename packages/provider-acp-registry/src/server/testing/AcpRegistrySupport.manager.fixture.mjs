import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const [manager, platform, ...args] = process.argv.slice(2);
const env = process.env;
const windows = platform === "win32";

function installExecutable(directory, name) {
  NodeFS.mkdirSync(directory, { recursive: true });
  if (windows) {
    NodeFS.copyFileSync(
      NodePath.join(env.SystemRoot, "System32", "where.exe"),
      NodePath.join(directory, name + ".exe"),
    );
  } else {
    NodeFS.writeFileSync(NodePath.join(directory, name), "#!/bin/sh\n", { mode: 0o755 });
  }
}

if (manager === "npm") {
  NodeFS.appendFileSync(env.FAKE_NPM_LOG, args.join(" ") + "\n");
  const prefix = env.npm_config_prefix || env.FAKE_NPM_PREFIX;
  const modules = windows
    ? NodePath.join(prefix, "node_modules")
    : NodePath.join(prefix, "lib", "node_modules");
  if (args[1] !== "--global") process.exit(64);
  switch (args[0]) {
    case "root":
      console.log(modules);
      break;
    case "prefix":
      console.log(prefix);
      break;
    case "install": {
      if (env.FAKE_NPM_INSTALL_FAILURE_LINES) {
        process.stderr.write(
          "npm notice resolving example dependency\n".repeat(
            Number(env.FAKE_NPM_INSTALL_FAILURE_LINES),
          ),
        );
        process.stderr.write("npm error see the complete log for details\n");
        process.exitCode = 1;
        break;
      }
      const root = NodePath.join(modules, "@example", "acp");
      NodeFS.mkdirSync(root, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(root, "package.json"), env.FAKE_NPM_MANIFEST);
      if (env.npm_config_bin_links !== "false") {
        installExecutable(windows ? prefix : NodePath.join(prefix, "bin"), "example-agent");
      }
      break;
    }
    default:
      process.exitCode = 64;
  }
} else if (manager === "uv") {
  const bin = env.UV_TOOL_BIN_DIR || env.FAKE_UV_BIN;
  NodeFS.appendFileSync(env.FAKE_UV_LOG, args.join(" ") + "\n");
  if (args.join(" ") === "tool dir --bin") {
    console.log(bin);
  } else if (args.join(" ") === "tool list") {
    if (NodeFS.existsSync(NodePath.join(bin, windows ? "fast-agent.exe" : "fast-agent"))) {
      console.log("fast-agent-acp v0.10.1\n- fast-agent");
    }
  } else if (args.join(" ") === "tool install --force fast-agent-acp==0.10.1") {
    installExecutable(bin, "fast-agent");
  } else {
    process.exitCode = 64;
  }
} else {
  process.exitCode = 64;
}
