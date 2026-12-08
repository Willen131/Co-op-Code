import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import {
  AuthSessionId,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ProviderInstanceId,
  ThreadId,
  MOBILE_DELEGATION_PATH,
  MOBILE_FILES_PATH,
  MOBILE_ACCESS_SUBJECT,
} from "@coop-code/contracts";
import * as HostProcess from "@coop-code/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as AssetAccess from "../assets/AssetAccess.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as NativeAppIconResolver from "../assets/NativeAppIconResolver.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as MobileAccess from "./MobileAccess.ts";
import * as Routes from "./http.ts";

it.effect("accepts only a paired phone on the active mapping and only the enabled field", () =>
  Effect.gen(function* () {
    const origin = "https://desktop.example.ts.net";
    const config = yield* ServerConfig.ServerConfig;
    const settings = yield* ServerSettings.ServerSettingsService;
    const app = yield* HttpRouter.toHttpEffect(
      Routes.layer.pipe(
        Layer.provide([
          Layer.succeed(ServerConfig.ServerConfig, {
            ...config,
            mode: "desktop",
            desktopMobileAccess: true,
          }),
          Layer.succeed(ServerSettings.ServerSettingsService, settings),
          Layer.mock(MobileAccess.MobileAccess)({
            mapping: Effect.succeed({ origin, login: "phone", port: 1234 }),
            fileAccess: Effect.succeed({ mode: "project", roots: [] }),
          }),
          Layer.mock(EnvironmentAuth.EnvironmentAuth)({
            authenticateHttpRequest: (req) =>
              Effect.succeed({
                sessionId: AuthSessionId.make("test"),
                subject: req.headers.cookie === "paired" ? MOBILE_ACCESS_SUBJECT : "other",
                scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
                method: "browser-session-cookie",
              }),
          }),
        ]),
      ),
    );
    const post = (
      url: string,
      body: unknown,
      cookie = "paired",
      host = "desktop.example.ts.net",
    ) => {
      const request = HttpServerRequest.fromWeb(
        new Request(origin + url, {
          method: "POST",
          headers: {
            host,
            origin,
            cookie,
            "content-type": "application/json",
            ...(host === "127.0.0.1"
              ? {}
              : { "x-forwarded-proto": "https", "tailscale-user-login": "phone" }),
          },
          body: JSON.stringify(body),
        }),
      ).modify({ remoteAddress: Option.some("127.0.0.1") });
      return app.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.map((r) => r.status),
      );
    };
    expect(yield* post(MOBILE_FILES_PATH, { action: "roots" })).toBe(200);
    expect(yield* post(MOBILE_FILES_PATH, { action: "roots" }, "other")).toBe(401);
    const link = { action: "locate", path: "/outside" };
    expect(yield* post(MOBILE_FILES_PATH, link, "other")).toBe(401);
    expect(yield* post(MOBILE_FILES_PATH, link)).toBe(404);
    const chunk = {
      action: "chunk",
      root: "project",
      path: "clip.mp4",
      offset: 0,
      length: 1,
      revision: "test",
    };
    expect(yield* post(MOBILE_FILES_PATH, chunk, "other")).toBe(401);
    expect(yield* post(MOBILE_FILES_PATH, { ...chunk, length: 1024 * 1024 + 1 })).toBe(400);
    expect(yield* post(MOBILE_FILES_PATH, { ...chunk, offset: -1 })).toBe(400);
    expect(yield* post(MOBILE_FILES_PATH, chunk)).toBe(404);
    expect(yield* post(MOBILE_DELEGATION_PATH, { enabled: false }, "paired", "127.0.0.1")).toBe(
      403,
    );
    expect(
      yield* post(MOBILE_DELEGATION_PATH, { enabled: false, credentialGuardMode: "off" }),
    ).toBe(400);
    const before = yield* settings.getSettings;
    for (const extra of [
      { agentPresets: [] },
      { fallbackChain: [] },
      { quotaCooldownMinutes: 1 },
      { content: "project rule" },
      { presetId: "review", idleDelaySeconds: 1 },
    ]) {
      expect(yield* post(MOBILE_DELEGATION_PATH, { enabled: false, ...extra })).toBe(400);
    }
    expect(yield* settings.getSettings).toEqual(before);
    expect(yield* post(MOBILE_DELEGATION_PATH, { enabled: false })).toBe(204);
    expect((yield* settings.getSettings).apiDelegation).toMatchObject({
      enabled: false,
      credentialGuardMode: "block",
    });
    expect(yield* post(MOBILE_DELEGATION_PATH, { enabled: true })).toBe(409);
    const instanceId = ProviderInstanceId.make("mock");
    yield* settings.updateSettings({
      textGenerators: {
        [instanceId]: {
          kind: "openaiCompatible",
          baseUrl: "https://example.test",
          apiKey: "",
          enabled: true,
        },
      },
      apiDelegation: { target: { instanceId, model: "test" } },
    });
    expect(yield* post(MOBILE_DELEGATION_PATH, { enabled: true })).toBe(204);
    expect((yield* settings.getSettings).apiDelegation.enabled).toBe(true);
  }).pipe(
    Effect.provide([
      ServerSettings.layerTest({ apiDelegation: { enabled: true, credentialGuardMode: "block" } }),
      ServerConfig.layerTest(process.cwd(), { prefix: "mobile-route-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
      NodeCrypto.layer,
      NodeServices.layer,
    ]),
  ),
);

it.live(
  "serves signed asset URLs to paired mobile GET requests and blocks unpaired or unsigned requests",
  () =>
    Effect.gen(function* () {
      const origin = "https://desktop.example.ts.net";
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mobile-asset-http-" });
      const realRoot = yield* fs.realPath(root);
      const sharedRoot = path.join(realRoot, "shared");
      const stateDir = path.join(realRoot, "state");
      const pngPath = path.join(sharedRoot, "pic.png");
      const pngBytes = new Uint8Array(24);
      pngBytes.set([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
      ]);
      new DataView(pngBytes.buffer).setUint32(16, 1);
      new DataView(pngBytes.buffer).setUint32(20, 1);
      yield* fs.makeDirectory(sharedRoot, { recursive: true });
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFile(pngPath, pngBytes);

      const baseConfig = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest(realRoot, stateDir)),
      );
      const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
        ...baseConfig,
        mode: "desktop",
        desktopMobileAccess: true,
      });
      const assetDeps = Layer.mergeAll(
        configLayer,
        NodeCrypto.layer,
        NodeHttpPlatform.layer,
        WorkspacePaths.layer,
      ).pipe(
        Layer.provideMerge(
          Layer.mergeAll(NodeServices.layer, Layer.succeed(HostProcess.HomeDirectory, realRoot)),
        ),
      );
      const signerLayer = AssetSigner.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(assetDeps),
      );
      const fullDeps = Layer.mergeAll(
        assetDeps,
        signerLayer,
        ServerSettings.layerTest(),
        Layer.mock(NativeAppIconResolver.NativeAppIconResolver)({}),
        Layer.mock(Orchestrator.OrchestratorV2)({}),
        Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
        Layer.succeed(BuiltInDrivers.SourceControlDrivers, []),
        Layer.mock(MobileAccess.MobileAccess)({
          mapping: Effect.succeed({ origin, login: "phone", port: 1234 }),
          fileAccess: Effect.succeed({ mode: "folders" as const, roots: [sharedRoot] }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateHttpRequest: (req) =>
            Effect.succeed({
              sessionId: AuthSessionId.make("phone-session"),
              subject: req.headers.cookie === "paired" ? MOBILE_ACCESS_SUBJECT : "other",
              scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              method: "browser-session-cookie",
            }),
        }),
      );

      const issued = yield* AssetAccess.issueAssetUrl({
        resource: { _tag: "workspace-file", threadId: ThreadId.make("t-1"), path: "pic.png" },
        workspaceRoot: sharedRoot,
      }).pipe(Effect.provide(fullDeps));

      const app = yield* HttpRouter.toHttpEffect(
        Layer.mergeAll(ServerHttp.layerAssetRoute, Routes.layer).pipe(Layer.provide(fullDeps)),
      );

      const get = (url: string, cookie = "paired") => {
        const request = HttpServerRequest.fromWeb(
          new Request(origin + url, {
            method: "GET",
            headers: {
              host: "desktop.example.ts.net",
              cookie,
              "x-forwarded-proto": "https",
              "tailscale-user-login": "phone",
            },
          }),
        ).modify({ remoteAddress: Option.some("127.0.0.1") });
        return app.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
          Effect.provide(fullDeps),
        );
      };

      const okRes = yield* get(issued.relativeUrl, "paired");
      expect(okRes.status).toBe(200);
      expect(okRes.headers["content-type"]).toContain("image/png");
      const webRes = HttpServerResponse.toWeb(okRes);
      const bodyBytes = yield* Effect.promise(() => webRes.arrayBuffer());
      expect(new Uint8Array(bodyBytes)).toEqual(pngBytes);

      const unpairedRes = yield* get(issued.relativeUrl, "other");
      expect(unpairedRes.status).toBe(401);

      const unsignedRes = yield* get(
        `${AssetAccess.ASSET_ROUTE_PREFIX}/unsigned/pic.png`,
        "paired",
      );
      expect(unsignedRes.status).toBe(404);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
