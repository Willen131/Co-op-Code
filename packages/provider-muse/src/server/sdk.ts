// @effect-diagnostics globalTimers:off
// The SDK owns process shutdown; native deadlines cover initialize before an Effect resource exists.
// @effect-diagnostics-next-line nodeBuiltinImport:off -- FileSystem.realPath is Node's JS realpath; museCanonicalPath needs the native one.
import * as NodeFSP from "node:fs/promises";

import {
  spawnMspConnection,
  type Connection,
  type ProcessExit,
  type SpawnedMspConnection,
} from "@muse-code/sdk";
import type { RuntimeMode } from "@coop-code/contracts";
import { envTrampoline, supportsEnvChdir } from "@coop-code/shared/envTrampoline";
import * as HostProcess from "@coop-code/shared/HostProcess";
import {
  npmNodeShimScript,
  npmShimExecutable,
  SpawnExecutableResolution,
} from "@coop-code/shared/shell";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class MuseSdkError extends Schema.TaggedError<MuseSdkError>()("MuseSdkError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Muse SDK ${this.operation} failed.`;
  }
}

export interface MuseSdkHost {
  readonly connection: Pick<
    Connection,
    | "command"
    | "request"
    | "mintCommandId"
    | "onNotification"
    | "onServerRequest"
    | "onProtocolError"
    | "closed"
  >;
  readonly initializeResult: Pick<SpawnedMspConnection["initializeResult"], "grantedCapabilities"> &
    Partial<Pick<SpawnedMspConnection["initializeResult"], "museHome">>;
  readonly exited: Promise<ProcessExit>;
  readonly stderrTail?: () => ReadonlyArray<string>;
  readonly close: () => Promise<void>;
}

export interface MuseLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

export interface MuseSdkHostOptions {
  readonly binaryPath: string;
  readonly launchArgs?: ReadonlyArray<string>;
  readonly launch?: MuseLaunch;
  readonly cwd?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly runtimeMode?: RuntimeMode;
  readonly readOnly?: boolean;
  /** Read-only generation needs session logging for turn/item notifications. */
  readonly sessionLogging?: boolean;
  readonly signal?: AbortSignal;
  readonly startupTimeoutMs?: number;
  readonly onProcessExit?: (exit: ProcessExit) => void;
}

export function makeMuseEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.keys(environment)
        .filter((key) => key.toUpperCase() !== "META_API_KEY")
        .map((key) => [key, environment[key]]),
    ),
    MUSE_NO_AUTO_UPDATE: "1",
  };
}

export function museVerbatimPath(path: string): string {
  if (path.startsWith("\\\\?\\")) return path;
  return path.startsWith("\\\\") ? `\\\\?\\UNC\\${path.slice(2)}` : `\\\\?\\${path}`;
}

// Native realpath corrects filesystem case as well as resolving symlinks.
export const museCanonicalPath = Effect.fn("museCanonicalPath")(function* (path: string) {
  return yield* Effect.tryPromise({
    try: () => NodeFSP.realpath(path),
    catch: (cause) => new MuseSdkError({ operation: "realpath", cause }),
  }).pipe(Effect.orElseSucceed(() => path));
});

// Windows turn roots need verbatim form; launch cmd.exe with the plain canonical path.
export const museWorkspaceRoot = Effect.fn("museWorkspaceRoot")(function* (path: string) {
  if ((yield* HostProcess.Platform) !== "win32") return yield* museCanonicalPath(path);
  const canonical = yield* Effect.tryPromise({
    try: () => NodeFSP.realpath(path),
    catch: (cause) => new MuseSdkError({ operation: "realpath", cause }),
  }).pipe(
    // A verbatim path takes `/` literally, so an unresolved root needs Windows separators.
    Effect.orElseSucceed(() => path.replaceAll("/", "\\")),
  );
  return museVerbatimPath(canonical);
});

function windowsEnvironmentValue(environment: NodeJS.ProcessEnv, name: string) {
  const key = Object.keys(environment).find(
    (candidate) => candidate.toUpperCase() === name.toUpperCase(),
  );
  return key === undefined ? undefined : environment[key];
}

const WINDOWS_SHELL_UNSAFE_CHARS = /[\u0000-\u001f\u007f%"!]/;

function assertSafeWindowsCmdToken(value: string, label: string): void {
  if (WINDOWS_SHELL_UNSAFE_CHARS.test(value)) {
    throw new Error(
      `Refusing to pass control characters, '%', '!', or '"' in Windows .cmd/.bat ${label}.`,
    );
  }
}

function escapeWindowsCmdToken(value: string): string {
  assertSafeWindowsCmdToken(value, "argument");
  // Arguments with whitespace are quoted by libuv; others need cmd metacharacters escaped.
  return /\s/.test(value) ? value : value.replace(/[()&<>@^|]/g, "^$&");
}

function isWindowsCmdLaunch(launch: MuseLaunch): boolean {
  return (
    /(?:^|[\\/])cmd(?:\.exe)?$/i.test(launch.command) &&
    launch.args[0]?.toLowerCase() === "/d" &&
    launch.args[1]?.toLowerCase() === "/c"
  );
}

/** Resolve Windows launchers with PATHEXT and run .cmd/.bat under cmd.exe; SDK spawn has no shell. */
export const museLaunch = Effect.fn("museLaunch")(function* (
  binaryPath: string,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<MuseLaunch, MuseSdkError> {
  if ((yield* HostProcess.Platform) !== "win32") return { command: binaryPath, args: [] };
  const env = environment ?? (yield* HostProcess.Environment);
  const resolveExecutable = yield* SpawnExecutableResolution;
  const resolved = resolveExecutable(binaryPath, "win32", env) ?? binaryPath;
  if (!/\.(?:cmd|bat)$/i.test(resolved)) return { command: resolved, args: [] };
  const shimExecutable = npmShimExecutable(resolved);
  if (shimExecutable !== undefined) return { command: shimExecutable, args: [] };
  const nodeShim = npmNodeShimScript(resolved);
  if (nodeShim !== undefined) {
    const nodeExecutable =
      nodeShim.bundledNode ?? resolveExecutable("node", "win32", env) ?? "node";
    return { command: nodeExecutable, args: [nodeShim.scriptPath] };
  }
  if (WINDOWS_SHELL_UNSAFE_CHARS.test(resolved)) {
    return yield* new MuseSdkError({
      operation: "launch",
      cause: new Error(
        `Refusing to pass control characters, '%', '!', or '"' in Windows .cmd/.bat launcher path.`,
      ),
    });
  }
  const systemRoot = windowsEnvironmentValue(env, "SystemRoot");
  return {
    command:
      windowsEnvironmentValue(env, "ComSpec") ??
      (systemRoot ? `${systemRoot}\\System32\\cmd.exe` : "cmd.exe"),
    // /d prevents AutoRun stdout; bare @ preserves quoted paths that cmd /c would unquote.
    args: [
      "/d",
      "/c",
      ...(/\s/.test(resolved) ? ["@", resolved] : [resolved.replace(/[()&<>@^|]/g, "^$&")]),
    ],
  };
});

export function museApprovalMode(runtimeMode: RuntimeMode) {
  return runtimeMode === "full-access" ? "allowAll" : "promptUnmatched";
}

// Select explicitly; Muse defaults may let an AI reviewer decide approvals.
export function musePermissionProfile(runtimeMode: RuntimeMode) {
  return runtimeMode === "full-access" ? ":unrestricted" : ":ask-me";
}

export function museServeArgs(
  options: Pick<MuseSdkHostOptions, "readOnly" | "sessionLogging" | "runtimeMode">,
) {
  const args = ["serve"];
  if (options.readOnly) {
    args.push("--disable-shell", "--disable-write");
    if (options.sessionLogging !== true) args.push("--no-session-log");
  } else {
    args.push("--trust-workspace");
    if (options.runtimeMode === "full-access") args.push("--disable-sandbox");
  }
  return args;
}

export function museInitializeParams(readOnly = false) {
  return {
    clientInfo: { name: "coop_code", title: "Co-op Code", version: "1" },
    capabilities: { requestedCapabilities: readOnly ? [] : ["sessionMcp"] },
  };
}

/** Owns cleanup before the handshake, even if initialize never replies. */
export async function createMuseSdkHost(
  options: MuseSdkHostOptions,
  spawn: typeof spawnMspConnection = spawnMspConnection,
): Promise<MuseSdkHost> {
  options.signal?.throwIfAborted();
  const launch = options.launch ?? { command: options.binaryPath, args: [] };
  const trailingArgs = [...(options.launchArgs ?? []), ...museServeArgs(options)];
  let spawnArgs: ReadonlyArray<string>;
  if (isWindowsCmdLaunch(launch)) {
    for (const token of launch.args.slice(2)) {
      assertSafeWindowsCmdToken(token, "launcher");
    }
    spawnArgs = [...launch.args, ...trailingArgs.map(escapeWindowsCmdToken)];
  } else {
    spawnArgs = [...launch.args, ...trailingArgs];
  }
  const handshake = spawn({
    command: launch.command,
    args: spawnArgs,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: options.environment ?? makeMuseEnvironment(),
    shutdownTimeoutMs: 10_000,
    ...(options.onProcessExit ? { onProcessExit: options.onProcessExit } : {}),
  });
  let closePromise: Promise<void> | undefined;
  const close = () => {
    options.signal?.removeEventListener("abort", onAbort);
    return (closePromise ??= handshake.close().then(() => undefined));
  };
  let rejectStartup: (reason: unknown) => void = () => {};
  const onAbort = () => {
    rejectStartup(options.signal?.reason ?? new Error("Muse SDK startup aborted."));
    void close().catch(() => {});
  };
  const interrupted = new Promise<never>((_resolve, reject) => {
    rejectStartup = reject;
  });
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) onAbort();
  const timer = setTimeout(
    () => rejectStartup(new Error("Muse SDK initialization timed out.")),
    options.startupTimeoutMs ?? 20_000,
  );
  timer.unref();
  try {
    const host = await Promise.race([
      handshake.initialize(museInitializeParams(options.readOnly)),
      interrupted,
    ]);
    if (host.initializeResult.schema?.version !== 1) {
      throw new Error("Muse SDK returned an unsupported protocol envelope version.");
    }
    // Fingerprint warnings permit additive schema changes; successful initialization proves readiness.
    return {
      connection: host.connection,
      initializeResult: host.initializeResult,
      exited: host.exited,
      stderrTail: () => handshake.child.stderrTail,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Cancellation waits for native shutdown before callers release startup resources. */
export const createMuseSdkHostEffect = Effect.fn("createMuseSdkHostEffect")(function* (
  options: Omit<MuseSdkHostOptions, "signal">,
  createHost: typeof createMuseSdkHost = createMuseSdkHost,
) {
  const native = options.launch ?? (yield* museLaunch(options.binaryPath, options.environment));
  // The Muse SDK hands libuv the cwd and the PATH search, which freeze the server while a
  // mount under either hangs; `env` does both in the child.
  const throughEnv =
    (yield* HostProcess.Platform) === "linux" && (yield* Effect.promise(supportsEnvChdir))
      ? envTrampoline(native.command, native.args, options.cwd)
      : undefined;
  const { cwd: _enteredByEnv, ...withoutCwd } = options;
  const hostOptions =
    throughEnv === undefined
      ? { ...options, launch: native }
      : { ...withoutCwd, launch: throughEnv };
  let startup: Promise<MuseSdkHost> | undefined;
  return yield* Effect.tryPromise({
    try: (signal) => {
      startup = createHost({ ...hostOptions, signal });
      return startup;
    },
    catch: (cause) => new MuseSdkError({ operation: "start", cause }),
  }).pipe(
    Effect.onInterrupt(() =>
      Effect.promise(async () => {
        await startup?.then(
          (host) => host.close(),
          () => {},
        );
      }),
    ),
  );
});
