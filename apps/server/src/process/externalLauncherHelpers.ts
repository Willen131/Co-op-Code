import { type EDITORS, type LaunchEditorInput } from "@coop-code/contracts";
import * as Base64 from "effect/encoding/Base64";
import * as Option from "effect/Option";
import type * as ChildProcess from "effect/process/ChildProcess";

export interface ProcessLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: ChildProcess.CommandOptions;
}

const TARGET_WITH_POSITION_PATTERN = /^(.*?):(\d+)(?::(\d+))?$/;

export const POWERSHELL_ARGUMENTS_PREFIX = [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-EncodedCommand",
] as const;

// Detached Windows PowerShell exits 0 without executing; only WSL interop keeps detached launches.
export const WINDOWS_POWERSHELL_DETACHED = false;

const DETACHED_IGNORE_STDIO_OPTIONS = {
  detached: true,
  stdin: "ignore",
  stdout: "ignore",
  stderr: "ignore",
} as const satisfies ChildProcess.CommandOptions;

export function isUncOrUrlTarget(target: string): boolean {
  return (
    /^(?:\\\\|\/\/)/.test(target) ||
    (/^[a-z][a-z0-9+.-]+:/i.test(target) && !/^[a-z]:[\\/]/i.test(target))
  );
}

export function isAllowedBrowserUrl(target: string): boolean {
  try {
    const parsed = new URL(target);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function resolveCommandEditorArgs(
  editor: (typeof EDITORS)[number],
  target: string,
  isDirectory: boolean,
  projectRoot: string | undefined,
  position: LaunchEditorInput["position"],
): ReadonlyArray<string> {
  const match = position === undefined ? TARGET_WITH_POSITION_PATTERN.exec(target) : null;
  const parsedTarget =
    position === undefined
      ? match?.[1] && match[2]
        ? Option.some({ path: match[1], line: match[2], column: Option.fromUndefinedOr(match[3]) })
        : Option.none()
      : Option.fromUndefinedOr(position.line).pipe(
          Option.map((line) => ({
            path: target,
            line: String(line),
            column: Option.fromUndefinedOr(position.column).pipe(Option.map(String)),
          })),
        );
  const positionedTarget = Option.match(parsedTarget, {
    onNone: () => target,
    onSome: ({ path, line, column }) => [path, line, ...Option.toArray(column)].join(":"),
  });
  switch (editor.launchStyle) {
    case "direct-path":
      return [positionedTarget];
    case "goto":
      if (isDirectory) return ["--new-window", target];
      if (position !== undefined && target.split(":").some((s) => !Number.isNaN(Number(s)))) {
        return [target];
      }
      return Option.isSome(parsedTarget) ? ["--goto", positionedTarget] : [target];
    case "line-column":
      return Option.match(parsedTarget, {
        onNone: () => [target],
        onSome: ({ path, line, column }) => [
          ...(projectRoot === undefined ? [] : [projectRoot]),
          "--line",
          line,
          ...Option.match(column, {
            onNone: () => [],
            onSome: (value) => ["--column", String(Math.max(0, Number(value) - 1))],
          }),
          path,
        ],
      });
  }
}

export function encodeUtf16LeBase64(input: string): string {
  const bytes = new Uint8Array(input.length * 2);
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    bytes[index * 2] = code & 0xff;
    bytes[index * 2 + 1] = code >>> 8;
  }
  return Base64.encode(bytes);
}

export function escapePowerShellStringLiteral(input: string): string {
  // PowerShell also recognises typographic apostrophes as single-quote delimiters.
  return `'${input.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
}

export function resolveWindowsRoot(env: NodeJS.ProcessEnv = {}): string {
  return env.SYSTEMROOT || env.windir || String.raw`C:\Windows`;
}

export function resolvePowerShellPath(env: NodeJS.ProcessEnv = {}): string {
  return `${resolveWindowsRoot(env)}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

export function shouldUseWindowsHostFromWsl(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = {},
): boolean {
  return (
    platform === "linux" &&
    (env.WSL_DISTRO_NAME !== undefined || env.WSL_INTEROP !== undefined) &&
    env.SSH_CONNECTION === undefined &&
    env.SSH_TTY === undefined &&
    env.container === undefined
  );
}

function resolveWslPowerShellPath(): string {
  return "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
}

function resolveWindowsBrowserLaunch(
  target: string,
  command: string,
  detached: boolean,
): ProcessLaunch {
  const encodedCommand = encodeUtf16LeBase64(
    `$ProgressPreference = 'SilentlyContinue'; Start ${escapePowerShellStringLiteral(target)}`,
  );
  return {
    command,
    args: [...POWERSHELL_ARGUMENTS_PREFIX, encodedCommand],
    options: {
      detached,
      shell: false,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    },
  };
}

export function buildBrowserLaunch(
  target: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = {},
): ProcessLaunch {
  if (platform === "darwin") {
    return { command: "open", args: [target], options: DETACHED_IGNORE_STDIO_OPTIONS };
  }
  if (platform === "win32") {
    return resolveWindowsBrowserLaunch(
      target,
      resolvePowerShellPath(env),
      WINDOWS_POWERSHELL_DETACHED,
    );
  }
  if (shouldUseWindowsHostFromWsl(platform, env)) {
    return resolveWindowsBrowserLaunch(target, resolveWslPowerShellPath(), true);
  }
  return { command: "xdg-open", args: [target], options: DETACHED_IGNORE_STDIO_OPTIONS };
}
