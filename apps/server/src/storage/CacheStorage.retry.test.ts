import { CacheStorageError } from "@coop-code/contracts";
import * as HostProcess from "@coop-code/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as CacheStorage from "./CacheStorage.ts";

const fileInfo = { type: "File", size: ByteSize.bytes(4) } as FileSystem.File.Info;

const removalError = (
  tag: PlatformError.SystemErrorTag,
  code: string,
): PlatformError.PlatformError =>
  PlatformError.systemError({
    _tag: tag,
    module: "FileSystem",
    method: "remove",
    pathOrDescriptor: "cache entry",
    cause: Object.assign(new Error(code), { code }),
  });

const setup = Effect.fn("setup")(function* (
  failures: ReadonlyArray<PlatformError.PlatformError>,
  platform: NodeJS.Platform,
) {
  const path = yield* Path.Path;
  const baseDir = path.resolve("cache-retry-virtual");
  const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
  const icons = path.join(paths.providerStatusCacheDir, "native-app-icons");
  const iconName = `${"a".repeat(64)}-128.png`;
  const icon = path.join(icons, iconName);
  let present = true;
  const attempts: Array<string> = [];
  const pending = [...failures];
  const held = Layer.succeed(
    FileSystem.FileSystem,
    FileSystem.makeNoop({
      realPath: (target) => Effect.succeed(target),
      readDirectoryEntries: (dir) =>
        Effect.succeed(dir === icons && present ? [{ name: iconName, type: "File" }] : []),
      lstat: (target) =>
        target === icon && present
          ? Effect.succeed(fileInfo)
          : Effect.fail(removalError("NotFound", "ENOENT")),
      remove: (target) =>
        Effect.suspend(() => {
          attempts.push(target);
          const error = pending.shift();
          if (error !== undefined) return Effect.fail(error);
          present = false;
          return Effect.void;
        }),
    }),
  );
  const service = yield* CacheStorage.CacheStorage.pipe(
    Effect.provide(
      CacheStorage.layer.pipe(
        Layer.provide(held),
        Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
      ),
    ),
    Effect.provideService(HostProcess.Platform, platform),
  );
  return { icon, attempts, isPresent: () => present, service };
});

describe("CacheStorage removal", () => {
  it.effect("retries a file Windows still holds locked until the removal succeeds", () =>
    Effect.gen(function* () {
      for (const [tag, code] of [
        ["Unknown", "EBUSY"],
        ["Unknown", "EPERM"],
        ["Unknown", "ENOTEMPTY"],
        ["Unknown", "EACCES"],
        ["Busy", "EBUSY"],
        ["PermissionDenied", "EPERM"],
      ] as const) {
        const error = removalError(tag, code);
        const { icon, attempts, isPresent, service } = yield* setup([error, error], "win32");
        const cleared = yield* service.clear("appIcons").pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(cleared)).toMatchObject({ id: "appIcons", bytes: 0 });
        expect(attempts).toEqual([icon, icon, icon]);
        expect(isPresent()).toBe(false);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("gives up after the last retry, and does not retry off Windows", () =>
    Effect.gen(function* () {
      for (const platform of ["win32", "linux"] as const) {
        const { icon, attempts, isPresent, service } = yield* setup(
          Array.from({ length: 6 }, () => removalError("Busy", "EBUSY")),
          platform,
        );
        const cleared = yield* service.clear("appIcons").pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("1 minute");
        expect(yield* Fiber.join(cleared)).toBeInstanceOf(CacheStorageError);
        expect(attempts).toEqual(Array.from({ length: platform === "win32" ? 4 : 1 }, () => icon));
        expect(isPresent()).toBe(true);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
