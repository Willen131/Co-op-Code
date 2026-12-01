const { createRequire } = require("node:module");
const path = require("node:path");

const requireFromServer = createRequire(path.resolve("apps/server/package.json"));
const pty = requireFromServer("node-pty");
const spawn = pty.spawn;
const failed = new Set();

// Fail the first native spawn in each startup-failure fixture. Reattaching must retain its error.
pty.spawn = function (file, args, options) {
  const cwd = options?.cwd;
  if (cwd && path.basename(cwd) === "terminal-startup-failure" && !failed.has(cwd)) {
    failed.add(cwd);
    throw new Error("Scenario PTY initialization failed");
  }
  return spawn.call(this, file, args, options);
};
