import * as HostProcess from "@coop-code/shared/HostProcess";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  MOBILE_ACCESS_ORIGIN_PATTERN,
  MOBILE_ACCESS_SUBJECT,
  MobileFileMode,
  type MobileAccessCommand,
  type MobileAccessState,
} from "@coop-code/contracts";
import {
  disableTailscaleServe,
  ensureTailscaleServe,
  readMobileServeRoute,
  readTailscaleMobileStatus,
} from "@coop-code/tailscale";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const Mapping = Schema.Struct({
  origin: Schema.String.check(Schema.isPattern(MOBILE_ACCESS_ORIGIN_PATTERN)),
  login: Schema.NonEmptyString,
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
});
type Mapping = typeof Mapping.Type;
const Preferences = Schema.Struct({
  enabled: Schema.Boolean,
  autoClose: Schema.Boolean,
  mapping: Schema.NullOr(Mapping),
  fileMode: Schema.optionalKey(MobileFileMode),
  folders: Schema.optionalKey(Schema.Array(Schema.String)),
});
const defaults: typeof Preferences.Type = { enabled: false, autoClose: true, mapping: null };
const PreferencesJson = Schema.fromJsonString(Preferences);
const decode = Schema.decodeEffect(PreferencesJson);
const encode = Schema.encodeEffect(PreferencesJson);
type Detection = Pick<MobileAccessState, "origin" | "status" | "mapped">;
type Problem = NonNullable<MobileAccessState["problem"]>;

export class MobileAccess extends Context.Service<
  MobileAccess,
  {
    readonly command: (command: MobileAccessCommand) => Effect.Effect<MobileAccessState>;
    readonly fileAccess: Effect.Effect<{ mode: MobileFileMode; roots: readonly string[] }>;
    readonly mapping: Effect.Effect<Mapping | null>;
    readonly awaitDisabled: Effect.Effect<void>;
    readonly withPairing: <A, E, R>(operation: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  }
>()("@coop-code/server/mobileAccess/MobileAccess") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const supported =
    config.mode === "desktop" &&
    config.desktopMobileAccess === true &&
    config.host === "127.0.0.1" &&
    config.desktopBootstrapSecret !== undefined &&
    ManagedLimits.allowsMobileAccess(policy);
  const file = path.join(config.stateDir, "mobile-access.json");
  const saved = supported
    ? yield* fs.readFileString(file).pipe(
        Effect.flatMap(decode),
        Effect.orElseSucceed(() => defaults),
      )
    : defaults;
  const state = yield* SubscriptionRef.make(saved.autoClose ? { ...saved, enabled: false } : saved);
  let project: string | null = null;
  const lock = yield* Semaphore.make(1);
  const activeMapping = SubscriptionRef.get(state).pipe(
    Effect.map((value) =>
      supported && value.enabled && value.mapping?.port === config.port ? value.mapping : null,
    ),
  );
  const unchecked: Detection = {
    origin: null,
    status: supported ? "unchecked" : "unsupported",
    mapped: false,
  };

  const save = Effect.fn("MobileAccess.save")(function* (value: typeof Preferences.Type) {
    // The in-memory gate must close even when the disk is full.
    if (!value.enabled) yield* SubscriptionRef.set(state, value);
    yield* fs.writeFileString(file + ".tmp", yield* encode(value), { mode: 0o600 });
    yield* fs.rename(file + ".tmp", file);
    if (value.enabled) yield* SubscriptionRef.set(state, value);
  });

  const status = Effect.fn("MobileAccess.detect")(function* (owned: Mapping | null) {
    if (!supported) return { detection: unchecked, mapping: null };
    const node = yield* readTailscaleMobileStatus.pipe(Effect.result);
    if (node._tag === "Failure") {
      const error = node.failure;
      const status =
        error._tag === "TailscaleCommandSpawnError"
          ? "notInstalled"
          : error._tag === "TailscaleCommandExitError" &&
              (error.stderrDiagnostic === "not-running" ||
                error.stderrDiagnostic === "not-logged-in")
            ? "offline"
            : "checkFailed";
      return { detection: { ...unchecked, status } satisfies Detection, mapping: null };
    }
    const { running, origin, login, httpsReady } = node.success;
    if (!running || !origin || !httpsReady || !login) {
      const status = !running
        ? "offline"
        : !origin
          ? "magicDns"
          : !httpsReady
            ? "https"
            : "identity";
      return { detection: { origin, status, mapped: false } satisfies Detection, mapping: null };
    }
    const route = yield* readMobileServeRoute(
      origin,
      owned?.origin === origin ? owned.port : config.port,
    ).pipe(Effect.orElseSucceed(() => "unknown" as const));
    const mapped = route === "ours" && owned?.origin === origin;
    const status =
      route === "public"
        ? "publicPort"
        : route === "unknown"
          ? "checkFailed"
          : route === "none" || mapped
            ? "available"
            : "portInUse";
    return {
      detection: { origin, status, mapped } satisfies Detection,
      mapping: status === "available" ? { origin, login, port: config.port } : null,
    };
  });

  const view = Effect.fn("MobileAccess.view")(function* (
    detection?: Detection,
    problem?: Problem,
    pairing?: MobileAccessState["pairing"],
  ) {
    const value = yield* SubscriptionRef.get(state);
    const mapping = yield* activeMapping;
    const devices = supported
      ? (yield* auth.listSessions())
          .filter((session) => session.subject === MOBILE_ACCESS_SUBJECT)
          .map((session) => ({
            sessionId: session.sessionId,
            name:
              [session.client.browser, session.client.os].filter(Boolean).join(" · ") ||
              session.client.userAgent ||
              session.client.deviceType,
            issuedAt: session.issuedAt.epochMilliseconds,
            lastActiveAt: session.lastConnectedAt?.epochMilliseconds ?? null,
            connected: session.connected,
          }))
      : [];
    return {
      ...unchecked,
      origin: mapping?.origin ?? value.mapping?.origin ?? null,
      mapped: mapping !== null,
      ...detection,
      enabled: mapping !== null,
      autoClose: value.autoClose,
      fileMode: value.fileMode ?? "project",
      folders: value.folders ?? [],
      project,
      devices,
      ...(problem ? { problem } : {}),
      ...(pairing ? { pairing } : {}),
    } satisfies MobileAccessState;
  });

  const revokeLinks = Effect.fn("MobileAccess.revokeLinks")(function* () {
    const links = yield* auth.listPairingLinks({ excludeSubjects: [] });
    yield* Effect.forEach(
      links.filter((link) => link.subject === MOBILE_ACCESS_SUBJECT),
      (link) => auth.revokePairingLink(link.id),
      { discard: true },
    );
  });

  const removeOwnedRoute = Effect.fn("MobileAccess.removeOwnedRoute")(function* (mapping: Mapping) {
    const route = yield* readMobileServeRoute(mapping.origin, mapping.port);
    if (route === "unknown") return false;
    if (route !== "ours") return route === "none";
    yield* disableTailscaleServe();
    return (yield* readMobileServeRoute(mapping.origin, mapping.port)) === "none";
  });

  const enable = Effect.fn("MobileAccess.enable")(function* (value: typeof Preferences.Type) {
    const { detection, mapping } = yield* status(value.mapping);
    if (!mapping) return yield* view(detection);
    const adopted = detection.mapped && value.mapping?.port === mapping.port;
    if (detection.mapped && !adopted && value.mapping) {
      if (!(yield* removeOwnedRoute(value.mapping))) return yield* view(detection, "cleanupFailed");
    }
    const installed = yield* Effect.gen(function* () {
      if (!adopted) yield* ensureTailscaleServe({ localPort: mapping.port });
      const verified = yield* readMobileServeRoute(mapping.origin, mapping.port);
      if (verified !== "ours") return false;
      yield* save({ ...value, enabled: true, mapping });
      return true;
    }).pipe(Effect.orElseSucceed(() => false));
    if (!installed) {
      if (!adopted) yield* removeOwnedRoute(mapping).pipe(Effect.ignore);
      return yield* view(detection, "serveFailed");
    }
    return yield* view({ ...detection, mapped: true });
  });

  const disable = Effect.fn("MobileAccess.disable")(function* (value: typeof Preferences.Type) {
    if (!value.enabled && !value.mapping) return yield* view();
    const disabled = { ...value, enabled: false };
    yield* save(disabled).pipe(Effect.ignore);
    const cleaned =
      value.mapping === null ||
      (yield* removeOwnedRoute(value.mapping).pipe(Effect.orElseSucceed(() => false)));
    yield* save({ ...disabled, mapping: cleaned ? null : value.mapping });
    yield* revokeLinks();
    return yield* view(undefined, cleaned ? undefined : "cleanupFailed");
  });

  const command = Effect.fn("MobileAccess.command")(
    function* (input: MobileAccessCommand) {
      const value = yield* SubscriptionRef.get(state);
      if (!supported) return yield* view();
      switch (input.action) {
        case "project":
          project = input.path;
          return yield* view();
        case "fileMode":
          yield* save({ ...value, fileMode: input.mode });
          return yield* view();
        case "addFolder":
        case "removeFolder": {
          const folders = new Set(value.folders);
          if (input.action === "addFolder") {
            if (!path.isAbsolute(input.path) || /^(?:\\\\|\/\/)/u.test(input.path))
              return yield* view(undefined, "requestFailed");
            const stat = yield* fs.stat(input.path).pipe(Effect.orElseSucceed(() => null));
            if (stat?.type !== "Directory") return yield* view(undefined, "requestFailed");
            folders.add(path.resolve(input.path));
          } else {
            const resolved = path.resolve(input.path);
            folders.delete(input.path);
            folders.delete(resolved);
            for (const folder of folders) {
              if (path.resolve(folder) === resolved) folders.delete(folder);
            }
          }
          yield* save({ ...value, folders: [...folders] });
          return yield* view();
        }
        case "status":
          return yield* view();
        case "detect": {
          const { detection } = yield* status(value.mapping);
          return yield* view(detection);
        }
        case "enable":
          return yield* enable(value);
        case "disable":
          return yield* disable(value);
        case "shutdown":
          return value.autoClose ? yield* disable(value) : yield* view();
        case "autoClose":
          yield* save({ ...value, autoClose: input.enabled });
          return yield* view();
        case "pair": {
          const mapping = yield* activeMapping;
          if (!mapping) return yield* view(undefined, "requestFailed");
          yield* revokeLinks();
          const grant = yield* auth.createPairingLink({
            subject: MOBILE_ACCESS_SUBJECT,
            scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            ttl: Duration.minutes(3),
          });
          const url = new URL("/pair", mapping.origin);
          url.hash = new URLSearchParams({ token: grant.credential }).toString();
          return yield* view(undefined, undefined, {
            url: url.href,
            expiresAt: grant.expiresAt.epochMilliseconds,
          });
        }
        case "revoke":
        case "revokeAll": {
          const sessionId = input.action === "revoke" ? input.sessionId : undefined;
          if (input.action === "revokeAll") yield* revokeLinks();
          const sessions = (yield* auth.listSessions()).filter(
            (session) =>
              session.subject === MOBILE_ACCESS_SUBJECT &&
              (sessionId === undefined || sessionId === session.sessionId),
          );
          yield* Effect.forEach(sessions, (session) => auth.revokeSession(session.sessionId), {
            discard: true,
          });
          return yield* view();
        }
      }
    },
    lock.withPermits(1),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.catch(() => view(undefined, "requestFailed")),
    Effect.orElseSucceed(() => ({
      ...unchecked,
      enabled: false,
      autoClose: true,
      devices: [],
      problem: "requestFailed" as const,
    })),
  );

  const env = yield* HostProcess.Environment;
  const systemRoot = env.SystemRoot || env.SYSTEMROOT || env.windir || "C:\\Windows";
  const windowsDrives = yield* spawner
    .string(
      ChildProcess.make(path.join(systemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"), [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -in 'Fixed','Removable','CDRom' -and $_.IsReady } | ForEach-Object { $_.Name }",
      ]),
    )
    .pipe(
      Effect.orElseSucceed(() => ""),
      Effect.cachedWithTTL("5 seconds"),
    );
  return MobileAccess.of({
    command,
    mapping: activeMapping,
    fileAccess: Effect.gen(function* () {
      const value = yield* SubscriptionRef.get(state);
      const mode = value.fileMode ?? "project";
      if (mode === "global") {
        if (path.sep === "/") return { mode, roots: ["/"] };
        const drives = yield* windowsDrives;
        return {
          mode,
          roots: drives
            .split(/\r?\n/u)
            .map((drive) => drive.trim())
            .filter((drive) => /^[A-Z]:\\$/iu.test(drive)),
        };
      }
      return {
        mode,
        roots: [
          ...new Set([
            ...(project ? [project] : []),
            ...(mode === "folders" ? (value.folders ?? []) : []),
          ]),
        ],
      };
    }),
    awaitDisabled: SubscriptionRef.changes(state).pipe(
      Stream.filter((value) => !value.enabled || value.mapping?.port !== config.port),
      Stream.take(1),
      Stream.runDrain,
    ),
    withPairing: lock.withPermits(1),
  });
});

export const layer = Layer.effect(MobileAccess, make);
