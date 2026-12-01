import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as MobileAccess from "./MobileAccess.ts";

const configLayer = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return {
      ...config,
      mode: "desktop" as const,
      host: "127.0.0.1",
      desktopMobileAccess: true,
      desktopBootstrapSecret: "test-desktop-secret",
    };
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "coop-mobile-access-" })));

const layer = MobileAccess.layer.pipe(
  Layer.provide(configLayer),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({ listSessions: () => Effect.succeed([]) }),
  ),
  Layer.provide(
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() =>
        Effect.die("The idle phone service must never launch a process"),
      ),
    ),
  ),
  Layer.provide(NodeServices.layer),
);

it.effect("leaves Serve untouched at startup, while disabled, and when quitting", () =>
  Effect.gen(function* () {
    const mobile = yield* MobileAccess.MobileAccess;
    expect(yield* mobile.mapping).toBeNull();
    const status = yield* mobile.command({ action: "status" });
    expect(status).toEqual({
      autoClose: true,
      enabled: false,
      origin: null,
      status: "unchecked",
      mapped: false,
      devices: [],
    });
    expect(yield* mobile.command({ action: "disable" })).toEqual(status);
    expect(yield* mobile.command({ action: "shutdown" })).toEqual(status);
  }).pipe(Effect.provide(layer)),
);
