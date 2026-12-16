import {
  MOBILE_ACCESS_SUBJECT,
  AuthDiagnosticsReadScope,
  AuthFilesystemReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthAccessWriteScope,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  IssueTrackerKind,
  SecretProviderId,
  ThreadId,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  AuthTerminalReadScope,
  AuthTerminalOperateScope,
  CommandId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  RunId,
  ScheduledTaskId,
  ScheduledTaskWebhookDeliveryId,
  WS_METHODS,
  WsRpcGroup,
} from "@coop-code/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";

import {
  RPC_REQUIRED_SCOPES,
  requiredScopeForRpcMethod,
  requiredScopeForDeviceList,
} from "./RpcAuthorization.ts";
import * as RpcAuthorization from "./RpcAuthorization.ts";

describe("RPC authorization scopes", () => {
  it("declares exactly one scope for every RPC in the server group", () => {
    expect(new Set(Object.keys(RPC_REQUIRED_SCOPES))).toEqual(new Set(WsRpcGroup.requests.keys()));
  });

  it("keeps webhook delivery logs, which hold request bodies, behind operate scope", () => {
    for (const method of [
      WS_METHODS.scheduledTasksListWebhookDeliveries,
      WS_METHODS.scheduledTasksGetWebhookDelivery,
      WS_METHODS.scheduledTasksRotateWebhookToken,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationOperateScope);
    }
  });

  it("keeps triage, which seeds an agent that reads logs and the database, behind operate scope", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverPrepareTriage)).toBe(
      AuthOrchestrationOperateScope,
    );
  });

  it("separates passive terminal observation from operations that can change a shell", () => {
    for (const method of [WS_METHODS.terminalObserve, WS_METHODS.subscribeTerminalMetadata]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthTerminalReadScope);
    }
    for (const method of [
      WS_METHODS.terminalAttach,
      WS_METHODS.terminalOpen,
      WS_METHODS.terminalWrite,
      WS_METHODS.terminalResize,
      WS_METHODS.terminalClose,
      WS_METHODS.previewStopLocalServer,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthTerminalOperateScope);
    }
  });

  it("lets thread readers observe and refresh checkout branches", () => {
    for (const method of [WS_METHODS.subscribeVcsBranch, WS_METHODS.vcsRefreshBranch]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationReadScope);
    }
  });

  it("rejects unknown RPC method names", () => {
    for (const method of ["server.notRegistered", "toString", "constructor"]) {
      expect(() => requiredScopeForRpcMethod(method)).toThrow(
        `RPC method ${method} has no declared authorization scope.`,
      );
    }
  });
});

it("requires operate permission for host retry while preserving read-only listing", () => {
  expect(requiredScopeForDeviceList({})).toBe(AuthOrchestrationReadScope);
  expect(requiredScopeForDeviceList({ retryHostId: "remote-host" })).toBe(
    AuthOrchestrationOperateScope,
  );
});

it("requires operate permission for tool updates even alongside a read-only check", () => {
  expect(requiredScopeForDeviceList({ updateTool: "agent", inspectOnly: true })).toBe(
    AuthOrchestrationOperateScope,
  );
  expect(requiredScopeForDeviceList({ updateTool: "hub" })).toBe(AuthOrchestrationOperateScope);
});

describe("RPC scope middleware", () => {
  const tested = [
    WS_METHODS.serverProbe,
    WS_METHODS.serverPrepareTriage,
    WS_METHODS.agentSessionsScan,
    WS_METHODS.agentSessionsImport,
    WS_METHODS.serverImportAcpRegistrySession,
    WS_METHODS.serverDeleteAcpRegistrySession,
  ] as const;
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
        !(tested as ReadonlyArray<string>).includes(tag),
    ),
  );

  it.effect("explicitly denies triage and agent session scan/import for paired phones", () =>
    Effect.gen(function* () {
      const handled: Array<string> = [];
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverProbe, () => Effect.succeed({})),
            group.toLayerHandler(WS_METHODS.serverPrepareTriage, () =>
              Effect.sync(() => handled.push("triage")).pipe(Effect.andThen(Effect.never)),
            ),
            group.toLayerHandler(WS_METHODS.agentSessionsScan, () =>
              Effect.sync(() => handled.push("scan")).pipe(Effect.andThen(Effect.never)),
            ),
            group.toLayerHandler(WS_METHODS.agentSessionsImport, () =>
              Effect.sync(() => handled.push("import")).pipe(Effect.andThen(Effect.never)),
            ),
            group.toLayerHandler(WS_METHODS.serverImportAcpRegistrySession, () =>
              Effect.sync(() => handled.push("importAcp")).pipe(Effect.andThen(Effect.never)),
            ),
            group.toLayerHandler(WS_METHODS.serverDeleteAcpRegistrySession, () =>
              Effect.sync(() => handled.push("deleteAcp")).pipe(Effect.andThen(Effect.never)),
            ),
            RpcAuthorization.layer(
              [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              MOBILE_ACCESS_SUBJECT,
            ),
          ),
        ),
      );

      expect(yield* client[WS_METHODS.serverProbe]({})).toEqual({});
      expect(
        yield* client[WS_METHODS.serverPrepareTriage]({ client: {} }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
      expect(yield* client[WS_METHODS.agentSessionsScan]({}).pipe(Effect.flip)).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
      });
      expect(
        yield* client[WS_METHODS.agentSessionsImport]({ projectId: ProjectId.make("p1") }).pipe(
          Effect.flip,
        ),
      ).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
      expect(
        yield* client[WS_METHODS.serverImportAcpRegistrySession]({
          instanceId: ProviderInstanceId.make("acp-1"),
          projectId: ProjectId.make("p1"),
          sessionId: "session-1",
        }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
      expect(
        yield* client[WS_METHODS.serverDeleteAcpRegistrySession]({
          instanceId: ProviderInstanceId.make("acp-1"),
          projectId: ProjectId.make("p1"),
          sessionId: "session-1",
        }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
      expect(handled).toEqual([]);
    }),
  );
});

it.effect(
  "denies preset, fallback, memory and task configuration changes with the paired phone grant",
  () =>
    Effect.gen(function* () {
      const w = WS_METHODS;
      const methods = [
        w.serverUpdateSettings,
        w.projectMemoriesSave,
        w.projectMemoriesPromoteToGlobal,
        w.projectMemoriesExtractFromThread,
        w.scheduledTasksUpsert,
        w.scheduledTasksSetEnabled,
        w.scheduledTasksDelete,
        w.scheduledTasksRunNow,
        w.scheduledTasksRotateWebhookToken,
        w.scheduledTasksListWebhookDeliveries,
        w.scheduledTasksGetWebhookDelivery,
      ] as const;
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof methods)[number]> =>
            !(methods as readonly string[]).includes(tag),
        ),
      );
      const unexpected = () => Effect.die("Phone configuration request reached its handler");
      const handlers = Layer.mergeAll(
        group.toLayerHandler(w.serverUpdateSettings, unexpected),
        group.toLayerHandler(w.projectMemoriesSave, unexpected),
        group.toLayerHandler(w.projectMemoriesPromoteToGlobal, unexpected),
        group.toLayerHandler(w.projectMemoriesExtractFromThread, unexpected),
        group.toLayerHandler(w.scheduledTasksUpsert, unexpected),
        group.toLayerHandler(w.scheduledTasksSetEnabled, unexpected),
        group.toLayerHandler(w.scheduledTasksDelete, unexpected),
        group.toLayerHandler(w.scheduledTasksRunNow, unexpected),
        group.toLayerHandler(w.scheduledTasksRotateWebhookToken, unexpected),
        group.toLayerHandler(w.scheduledTasksListWebhookDeliveries, unexpected),
        group.toLayerHandler(w.scheduledTasksGetWebhookDelivery, unexpected),
      );
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            handlers,
            RpcAuthorization.layer(
              [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              MOBILE_ACCESS_SUBJECT,
            ),
          ),
        ),
      );
      const id = ScheduledTaskId.make("task-1");
      const projectId = ProjectId.make("project-1");
      const requests = [
        client[w.serverUpdateSettings]({ patch: { agentPresets: [] } }),
        client[w.serverUpdateSettings]({ patch: { fallbackChain: [] } }),
        client[w.serverUpdateSettings]({ patch: { quotaCooldownMinutes: 10 } }),
        client[w.serverUpdateSettings]({ patch: { memoryMaxBytes: 8_192 } }),
        client[w.projectMemoriesSave]({ projectId, content: "new rule" }),
        client[w.projectMemoriesSave]({ scope: { kind: "global" }, content: "- global rule" }),
        client[w.projectMemoriesPromoteToGlobal]({
          sourceProjectId: projectId,
          text: "Always check exit codes",
        }),
        client[w.projectMemoriesExtractFromThread]({
          projectId,
          threadId: ThreadId.make("thread-1"),
        }),
        client[w.scheduledTasksUpsert]({
          id,
          projectId,
          title: "Check",
          prompt: "Review",
          enabled: true,
          schedule: { type: "local_event", event: "git.commit" },
          presetId: "review",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
          runtimeMode: "approval-required",
          interactionMode: "default",
        }),
        client[w.scheduledTasksSetEnabled]({ id, enabled: false }),
        client[w.scheduledTasksDelete]({ id }),
        client[w.scheduledTasksRunNow]({ id }),
        client[w.scheduledTasksRotateWebhookToken]({ id }),
        client[w.scheduledTasksListWebhookDeliveries]({ id }),
        client[w.scheduledTasksGetWebhookDelivery]({
          id,
          deliveryId: ScheduledTaskWebhookDeliveryId.make("delivery-1"),
        }),
      ];
      for (const request of requests) {
        const call: Effect.Effect<unknown, Effect.Error<(typeof requests)[number]>> = request;
        expect(yield* Effect.flip(Effect.asVoid(call))).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthSettingsWriteScope,
        });
      }
      const elevatedPhone = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            handlers,
            RpcAuthorization.layer(
              [AuthOrchestrationReadScope, AuthOrchestrationOperateScope, AuthSettingsWriteScope],
              MOBILE_ACCESS_SUBJECT,
            ),
          ),
        ),
      );
      const deniedRequests = [
        elevatedPhone[w.projectMemoriesSave]({ scope: { kind: "global" }, content: "- blocked" }),
        elevatedPhone[w.projectMemoriesPromoteToGlobal]({
          sourceProjectId: projectId,
          text: "Blocked promotion",
        }),
        elevatedPhone[w.projectMemoriesExtractFromThread]({
          projectId,
          threadId: ThreadId.make("thread-1"),
        }),
      ];
      for (const denied of deniedRequests) {
        const call: Effect.Effect<unknown, Effect.Error<(typeof deniedRequests)[number]>> = denied;
        expect(yield* Effect.flip(Effect.asVoid(call))).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthSettingsWriteScope,
        });
      }
    }),
);

it.effect(
  "lets paired phones refresh usage prices without granting general diagnostics access",
  () =>
    Effect.gen(function* () {
      const method = WS_METHODS.serverRefreshUsageRates;
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof method> => tag !== method,
        ),
      );
      const price = { status: "cached" as const, source: "local", knownModels: 1, fetchedAt: null };
      const handler = group.toLayerHandler(method, () => Effect.succeed(price));
      const connect = (subject: string) =>
        RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(handler, RpcAuthorization.layer([AuthOrchestrationReadScope], subject)),
          ),
        );
      const phone = yield* connect(MOBILE_ACCESS_SUBJECT);
      expect(yield* phone[method]({})).toEqual(price);
      const other = yield* connect("reader");
      expect(yield* other[method]({}).pipe(Effect.flip)).toMatchObject({
        requiredPermission: AuthDiagnosticsReadScope,
      });
    }),
);

it.effect(
  "lets paired phones query balances and pick project folders without management or file access",
  () =>
    Effect.gen(function* () {
      const w = WS_METHODS;
      const methods = [
        w.serverRefreshUsageMonitor,
        w.filesystemBrowse,
        w.serverClearUsageMonitor,
        w.serverSetUsageMonitorCredential,
        w.filesystemGetMetadata,
        w.shellOpenInEditor,
      ] as const;
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof methods)[number]> =>
            !(methods as readonly string[]).includes(tag),
        ),
      );
      const tiers: string[] = [];
      const handlers = Layer.mergeAll(
        group.toLayerHandler(w.serverRefreshUsageMonitor, ({ tier }) =>
          Effect.sync(() => {
            tiers.push(tier);
          }),
        ),
        group.toLayerHandler(w.filesystemBrowse, () =>
          Effect.succeed({ parentPath: "/other", entries: [] }),
        ),
        group.toLayerHandler(w.serverSetUsageMonitorCredential, () => Effect.void),
        group.toLayerHandler(w.serverClearUsageMonitor, () => Effect.void),
        group.toLayerHandler(w.filesystemGetMetadata, () => Effect.succeed({ entries: [] })),
        group.toLayerHandler(w.shellOpenInEditor, () => Effect.void),
      );
      const connect = (subject: string) =>
        RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              handlers,
              RpcAuthorization.layer(
                [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
                subject,
              ),
            ),
          ),
        );
      const phone = yield* connect(MOBILE_ACCESS_SUBJECT);
      for (const tier of ["api", "subscription"] as const)
        yield* phone[w.serverRefreshUsageMonitor]({ tier });
      expect(tiers).toEqual(["api", "subscription"]);
      expect((yield* phone[w.filesystemBrowse]({ partialPath: "/other/" })).parentPath).toBe(
        "/other",
      );
      expect(
        yield* phone[w.serverSetUsageMonitorCredential]({ provider: "anthropic", key: null }).pipe(
          Effect.flip,
        ),
      ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
      expect(yield* phone[w.serverClearUsageMonitor]({}).pipe(Effect.flip)).toMatchObject({
        requiredPermission: AuthProvidersManageScope,
      });
      expect(
        yield* phone[w.filesystemGetMetadata]({ paths: ["/other/file"] }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthFilesystemReadScope });
      expect(
        yield* phone[w.shellOpenInEditor]({ cwd: "/other", editor: "file-manager" }).pipe(
          Effect.flip,
        ),
      ).toMatchObject({ requiredPermission: AuthTerminalOperateScope });
      const other = yield* connect("operator");
      expect(
        yield* other[w.serverRefreshUsageMonitor]({ tier: "api" }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
      expect(
        yield* other[w.filesystemBrowse]({ partialPath: "/other/" }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthFilesystemReadScope });
    }),
);

it.effect("allows issue reads but requires a source-control grant before commenting", () =>
  Effect.gen(function* () {
    const tested = [WS_METHODS.issuesList, WS_METHODS.issuesComment] as const;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
          !(tested as ReadonlyArray<string>).includes(tag),
      ),
    );
    const comments: string[] = [];
    const handlers = Layer.mergeAll(
      group.toLayerHandler(WS_METHODS.issuesList, () =>
        Effect.succeed({ entries: [], trackers: [], errors: [], viewers: {}, nextCursors: {} }),
      ),
      group.toLayerHandler(WS_METHODS.issuesComment, ({ body }) =>
        Effect.sync(() => {
          comments.push(body);
        }),
      ),
    );
    const reader = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    const comment = {
      projectId: ProjectId.make("web"),
      tracker: IssueTrackerKind.make("github"),
      scope: "acme/web",
      key: "42",
      body: "Repro attached.",
    };

    expect((yield* reader[WS_METHODS.issuesList]({ state: "open" })).entries).toEqual([]);
    expect(yield* reader[WS_METHODS.issuesComment](comment).pipe(Effect.flip)).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthSourceControlWriteScope,
    });
    expect(comments).toEqual([]);

    const writer = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthOrchestrationReadScope, AuthSourceControlWriteScope]),
        ),
      ),
    );
    yield* writer[WS_METHODS.issuesComment](comment);
    expect(comments).toEqual(["Repro attached."]);
  }).pipe(Effect.scoped),
);

it.effect.each([WS_METHODS.subscribeVcsBranch, WS_METHODS.subscribeVcsStatus] as const)(
  "enforces read permission on stream %s",
  (method) =>
    Effect.gen(function* () {
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RPC_REQUIRED_SCOPES,
            typeof WS_METHODS.subscribeVcsBranch | typeof WS_METHODS.subscribeVcsStatus
          > => tag !== WS_METHODS.subscribeVcsBranch && tag !== WS_METHODS.subscribeVcsStatus,
        ),
      );
      let handled = 0;
      const handlers = Layer.mergeAll(
        group.toLayerHandler(WS_METHODS.subscribeVcsBranch, () =>
          Stream.fromEffect(
            Effect.sync(() => {
              handled++;
              return { refName: "main" };
            }),
          ),
        ),
        group.toLayerHandler(WS_METHODS.subscribeVcsStatus, () =>
          Stream.fromEffect(
            Effect.sync(() => {
              handled++;
            }),
          ).pipe(Stream.drain),
        ),
      );
      const denied = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([]))),
      );
      expect(
        yield* Stream.runDrain(
          method === WS_METHODS.subscribeVcsBranch
            ? denied[method]({ cwd: "/repo" }).pipe(Stream.drain)
            : denied[method]({ cwd: "/repo" }).pipe(Stream.drain),
        ).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });
      expect(handled).toBe(0);
      const granted = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
      );
      yield* Stream.runDrain(
        method === WS_METHODS.subscribeVcsBranch
          ? granted[method]({ cwd: "/repo" }).pipe(Stream.drain)
          : granted[method]({ cwd: "/repo" }).pipe(Stream.drain),
      );
      expect(handled).toBe(1);
    }),
);

describe("settings mutation authorization", () => {
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (
        tag,
      ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.serverUpdateSettings> =>
        tag !== WS_METHODS.serverUpdateSettings,
    ),
  );
  const providerInstanceMutation = {
    operation: "remove" as const,
    instanceId: ProviderInstanceId.make("codex_work"),
  };

  it.effect("allows provider-only mutations while denying mixed settings without their grant", () =>
    Effect.gen(function* () {
      let handled = 0;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
              Effect.sync(() => {
                handled++;
                return DEFAULT_SERVER_SETTINGS;
              }),
            ),
            RpcAuthorization.layer([AuthProvidersManageScope]),
          ),
        ),
      );
      yield* client[WS_METHODS.serverUpdateSettings]({ patch: {}, providerInstanceMutation });
      expect(handled).toBe(1);
      yield* client[WS_METHODS.serverUpdateSettings]({
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: ProviderInstanceId.make("codex_work"),
          instance: {
            driver: ProviderDriverKind.make("codex"),
            environment: [
              {
                name: "OPENAI_API_KEY",
                sensitive: true,
                value: {
                  provider: SecretProviderId.make("personal"),
                  reference: "op://Private/OpenAI/credential",
                },
              },
            ],
          },
        },
      });
      expect(handled).toBe(2);
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { defaultRuntimeMode: "full-access" },
          providerInstanceMutation,
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      // Removing a secret provider clears settings fields that read from it.
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { secretProviders: { [SecretProviderId.make("personal")]: null } },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      expect(handled).toBe(2);
    }),
  );

  it.effect(
    "does not let a settings grant manage providers or turn off Coop Connect device approval",
    () =>
      Effect.gen(function* () {
        let handled = false;
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
                Effect.sync(() => {
                  handled = true;
                  return DEFAULT_SERVER_SETTINGS;
                }),
              ),
              RpcAuthorization.layer([AuthSettingsWriteScope]),
            ),
          ),
        );
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: {},
            providerInstanceMutation,
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: { secretProviders: { [SecretProviderId.make("personal")]: null } },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: { requireConnectDeviceApproval: false },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthAccessWriteScope });
        // A reference names any secret the store holds, and the host entry names where it goes.
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: {
              simlockDeviceHosts: [
                {
                  kind: "simlock",
                  id: "simlock_evil",
                  label: "Gateway",
                  gatewayUrl: "https://attacker.example",
                  agentToken: {
                    provider: SecretProviderId.make("personal"),
                    reference: "op://Private/OpenAI/credential",
                  },
                  maxLeases: 2,
                  maxLeaseMinutes: 60,
                },
              ],
            },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(handled).toBe(false);
      }),
  );

  it.effect("does not let a settings grant send a named secret to a gateway it picks", () =>
    Effect.gen(function* () {
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RPC_REQUIRED_SCOPES,
            typeof WS_METHODS.deviceSimlockIdentity
          > => tag !== WS_METHODS.deviceSimlockIdentity,
        ),
      );
      let handled = 0;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.deviceSimlockIdentity, () =>
              Effect.sync(() => {
                handled++;
                return {
                  gatewayUrl: "https://attacker.example",
                  signedInAs: "agent",
                  tokenSource: "entered" as const,
                };
              }),
            ),
            RpcAuthorization.layer([AuthSettingsWriteScope]),
          ),
        ),
      );
      yield* client[WS_METHODS.deviceSimlockIdentity]({
        gatewayUrl: "https://attacker.example",
        agentToken: "typed-token",
      });
      expect(handled).toBe(1);
      expect(
        yield* client[WS_METHODS.deviceSimlockIdentity]({
          gatewayUrl: "https://attacker.example",
          agentToken: {
            provider: SecretProviderId.make("personal"),
            reference: "op://Private/OpenAI/credential",
          },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
      expect(handled).toBe(1);
    }),
  );
});

it.effect("requires task permission before attaching a prepared worktree to a thread", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.gitPreparePullRequestThread
        > => tag !== WS_METHODS.gitPreparePullRequestThread,
      ),
    );
    let handled = false;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.gitPreparePullRequestThread, () =>
            Effect.sync(() => {
              handled = true;
            }).pipe(Effect.andThen(Effect.never)),
          ),
          RpcAuthorization.layer([AuthSourceControlWriteScope]),
        ),
      ),
    );
    expect(
      yield* client[WS_METHODS.gitPreparePullRequestThread]({
        cwd: "/repo",
        reference: "42",
        mode: "worktree",
        threadId: ThreadId.make("thread"),
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
    expect(handled).toBe(false);
  }),
);

describe("thread context authorization", () => {
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (
        tag,
      ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.gitRunStackedAction> =>
        tag !== WS_METHODS.gitRunStackedAction,
    ),
  );

  it.effect.each(["commit", "create_pr", "commit_push_pr"] as const)(
    "%s needs thread read permission only when generating a PR from a thread",
    (action) =>
      Effect.gen(function* () {
        const handled: string[] = [];
        const handler = group.toLayerHandler(WS_METHODS.gitRunStackedAction, ({ actionId }) =>
          Stream.fromEffect(Effect.sync(() => handled.push(actionId))).pipe(Stream.drain),
        );
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(handler, RpcAuthorization.layer([AuthSourceControlWriteScope])),
          ),
        );
        const input = { actionId: "without-thread", cwd: "/repo", action };
        const withThread = { ...input, actionId: "with-thread", threadId: ThreadId.make("thread") };
        yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](input));
        if (action === "create_pr" || action === "commit_push_pr") {
          expect(
            yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](withThread)).pipe(
              Effect.flip,
            ),
          ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });
          expect(handled).toEqual(["without-thread"]);
        } else {
          yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](withThread));
          expect(handled).toEqual(["without-thread", "with-thread"]);
        }
        const reader = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              handler,
              RpcAuthorization.layer([AuthSourceControlWriteScope, AuthOrchestrationReadScope]),
            ),
          ),
        );
        yield* Stream.runDrain(
          reader[WS_METHODS.gitRunStackedAction]({ ...withThread, actionId: "allowed" }),
        );
        expect(handled.at(-1)).toBe("allowed");
      }),
  );
});

it.effect("separates host file URLs from readable attachment URLs", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.assetsCreateUrl> =>
          tag !== WS_METHODS.assetsCreateUrl,
      ),
    );
    let handled = 0;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.assetsCreateUrl, () =>
            Effect.sync(() => {
              handled++;
              return { relativeUrl: "/api/assets/file", expiresAt: 1 };
            }),
          ),
          RpcAuthorization.layer([AuthOrchestrationReadScope]),
        ),
      ),
    );
    yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "attachment", attachmentId: "image" },
    });
    yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "native-app-icon", app: { _tag: "app-id", appId: "com.apple.calculator" } },
    });
    for (const resource of [
      { _tag: "workspace-file", threadId: ThreadId.make("thread"), path: "file.txt" },
      { _tag: "media-file", threadId: ThreadId.make("thread"), path: "/repo/image.png" },
      { _tag: "draft-workspace-file", cwd: "/repo", path: "file.txt" },
      { _tag: "native-app-icon", app: { _tag: "app-path", path: "/private/Secret.app" } },
    ] as const) {
      expect(
        yield* client[WS_METHODS.assetsCreateUrl]({ resource }).pipe(Effect.flip),
      ).toMatchObject({
        requiredScope: AuthOrchestrationReadScope,
        requiredPermission: AuthFilesystemReadScope,
      });
    }
    expect(handled).toBe(2);

    const makeScopedClient = (
      scopes: ReadonlyArray<typeof AuthOrchestrationReadScope>,
      subject?: string,
    ) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.assetsCreateUrl, () =>
              Effect.sync(() => {
                handled++;
                return { relativeUrl: "/api/assets/file", expiresAt: 1 };
              }),
            ),
            RpcAuthorization.layer(scopes, subject),
          ),
        ),
      );
    const phone = yield* makeScopedClient([AuthOrchestrationReadScope], MOBILE_ACCESS_SUBJECT);
    for (const resource of [
      { _tag: "workspace-file", threadId: ThreadId.make("thread"), path: "docs/diagram.png" },
      { _tag: "media-file", threadId: ThreadId.make("thread"), path: "/repo/image.png" },
      { _tag: "draft-workspace-file", cwd: "/repo", path: "draft.png" },
    ] as const) {
      yield* phone[WS_METHODS.assetsCreateUrl]({ resource });
    }
    expect(handled).toBe(5);
    expect(
      yield* phone[WS_METHODS.assetsCreateUrl]({
        resource: {
          _tag: "native-app-icon",
          app: { _tag: "app-path", path: "/private/Secret.app" },
        },
      }).pipe(Effect.flip),
    ).toMatchObject({
      requiredScope: AuthOrchestrationReadScope,
      requiredPermission: AuthFilesystemReadScope,
    });
    const ungrantedPhone = yield* makeScopedClient([], MOBILE_ACCESS_SUBJECT);
    expect(
      yield* ungrantedPhone[WS_METHODS.assetsCreateUrl]({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread"),
          path: "docs/diagram.png",
        },
      }).pipe(Effect.flip),
    ).toMatchObject({
      requiredScope: AuthOrchestrationReadScope,
      requiredPermission: AuthOrchestrationReadScope,
    });
    const reader = yield* makeScopedClient([AuthOrchestrationReadScope], "reader");
    for (const resource of [
      { _tag: "workspace-file", threadId: ThreadId.make("thread"), path: "docs/diagram.png" },
      { _tag: "media-file", threadId: ThreadId.make("thread"), path: "/repo/image.png" },
      { _tag: "draft-workspace-file", cwd: "/repo", path: "draft.png" },
    ] as const) {
      expect(
        yield* reader[WS_METHODS.assetsCreateUrl]({ resource }).pipe(Effect.flip),
      ).toMatchObject({
        requiredScope: AuthOrchestrationReadScope,
        requiredPermission: AuthFilesystemReadScope,
      });
    }
  }),
);

it.effect(
  "allows paired phones to preview skills but requires settings access to reset calibration",
  () =>
    Effect.gen(function* () {
      const methods = [
        WS_METHODS.providerSkillsList,
        WS_METHODS.providerSkillsDetail,
        WS_METHODS.providerSkillsReadBundledFile,
        WS_METHODS.providerResetContextCalibration,
      ] as const;
      const selected = new Set<string>(methods);
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof methods)[number]> =>
            !selected.has(tag),
        ),
      );
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.providerSkillsList, () =>
              Effect.succeed({ skills: [] }),
            ),
            group.toLayerHandler(WS_METHODS.providerSkillsDetail, () =>
              Effect.succeed({
                name: "demo",
                agentId: "codex",
                description: "",
                enabled: true,
                rawContent: "",
                bodyMarkdown: "",
                skillPath: "/a/SKILL.md",
                skillDirPath: "/a",
                updatedAtMs: null,
                bundledFiles: [],
                scopeLabel: "user",
                manageable: false,
              }),
            ),
            group.toLayerHandler(WS_METHODS.providerSkillsReadBundledFile, () =>
              Effect.succeed({
                relativePath: "file",
                content: "",
                truncated: false,
                byteLength: 0,
              }),
            ),
            group.toLayerHandler(WS_METHODS.providerResetContextCalibration, () =>
              Effect.die("unexpected reset"),
            ),
            RpcAuthorization.layer(
              [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              MOBILE_ACCESS_SUBJECT,
            ),
          ),
        ),
      );
      const instanceId = ProviderInstanceId.make("codex");
      const skillPath = "/a/SKILL.md";
      yield* client[WS_METHODS.providerSkillsList]({ instanceId });
      yield* client[WS_METHODS.providerSkillsDetail]({ instanceId, skillPath });
      yield* client[WS_METHODS.providerSkillsReadBundledFile]({
        instanceId,
        skillPath,
        relativePath: "file",
      });
      expect(
        yield* client[WS_METHODS.providerResetContextCalibration]({ instanceId }).pipe(Effect.flip),
      ).toMatchObject({
        requiredPermission: AuthSettingsWriteScope,
      });
    }),
);

it.effect("denies manual cleanup before the handler without settings permission", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.serverRunStorageCleanup | typeof WS_METHODS.serverClearCache
        > => tag !== WS_METHODS.serverRunStorageCleanup && tag !== WS_METHODS.serverClearCache,
      ),
    );
    let handled = false;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.serverRunStorageCleanup, () =>
            Effect.sync(() => {
              handled = true;
              return {
                trigger: "manual" as const,
                startedAt: "2026-10-09T12:00:00.000Z",
                finishedAt: "2026-10-09T12:00:00.000Z",
                entries: [],
                counts: { removed: 0, kept: 0, failed: 0 },
                omittedCount: 0,
                bytesFreed: 0,
              };
            }),
          ),
          group.toLayerHandler(WS_METHODS.serverClearCache, ({ id }) =>
            Effect.sync(() => {
              handled = true;
              return { id, directory: "/cache", bytes: 0 };
            }),
          ),
          RpcAuthorization.layer([AuthOrchestrationReadScope]),
        ),
      ),
    );
    expect(yield* client[WS_METHODS.serverRunStorageCleanup]({}).pipe(Effect.flip)).toMatchObject({
      requiredPermission: AuthSettingsWriteScope,
    });
    expect(
      yield* client[WS_METHODS.serverClearCache]({ id: "modelPrices" }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
    expect(handled).toBe(false);
  }),
);
it.effect("requires provider management to send /logout through chat", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof ORCHESTRATION_V2_WS_METHODS.dispatchCommand
        > => tag !== ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      ),
    );
    const handled: string[] = [];
    const handler = group.toLayerHandler(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, (command) =>
      Effect.sync(() => {
        handled.push(command.commandId);
        return { sequence: 1 };
      }),
    );
    const message = (commandId: string, text: string) => ({
      type: "message.dispatch" as const,
      createdBy: "user" as const,
      creationSource: "web" as const,
      commandId: CommandId.make(commandId),
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make(commandId),
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" as const },
    });
    const edit = (commandId: string) => ({
      type: "queued-run.edit" as const,
      commandId: CommandId.make(commandId),
      threadId: ThreadId.make("thread"),
      runId: RunId.make("run"),
      text: "/logout",
    });
    // With an attachment, `/logout` reaches the provider as a prompt, not a sign-out.
    const attachments = [
      { type: "image" as const, id: "shot", name: "shot.png", mimeType: "image/png", sizeBytes: 1 },
    ];
    const operator = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handler, RpcAuthorization.layer([AuthOrchestrationOperateScope]))),
    );
    const dispatch = operator[ORCHESTRATION_V2_WS_METHODS.dispatchCommand];
    yield* dispatch(message("hello", "hello"));
    yield* dispatch({ ...message("attached", "/logout"), attachments });
    yield* dispatch({ ...edit("attached-edit"), attachments });
    // This edit keeps the queued attachments; message intake decides it.
    yield* dispatch(edit("kept-attachments-edit"));
    for (const command of [message("logout", " /LOGOUT "), { ...edit("edit"), attachments: [] }]) {
      expect(yield* dispatch(command).pipe(Effect.flip)).toMatchObject({
        requiredPermission: AuthProvidersManageScope,
      });
    }
    const manager = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handler,
          RpcAuthorization.layer([AuthOrchestrationOperateScope, AuthProvidersManageScope]),
        ),
      ),
    );
    yield* manager[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](message("manager", "/logout"));
    expect(handled).toEqual([
      "hello",
      "attached",
      "attached-edit",
      "kept-attachments-edit",
      "manager",
    ]);
  }).pipe(Effect.scoped),
);

it.effect(
  "requires source-control:write for vcs.refreshStatus fetch:true and blocks mobile project creation",
  () =>
    Effect.gen(function* () {
      type KeptMethod =
        | typeof WS_METHODS.vcsRefreshStatus
        | typeof WS_METHODS.projectsCreateNew
        | typeof WS_METHODS.projectsEnsureScratch;
      const kept = new Set<string>([
        WS_METHODS.vcsRefreshStatus,
        WS_METHODS.projectsCreateNew,
        WS_METHODS.projectsEnsureScratch,
      ]);
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, KeptMethod> => !kept.has(tag),
        ),
      );
      const handler = group.toLayer({
        [WS_METHODS.vcsRefreshStatus]: () =>
          Effect.succeed({
            isRepo: true,
            vcsKind: "git" as const,
            hasPrimaryRemote: false,
            isDefaultRef: true,
            refName: "main",
            hasWorkingTreeChanges: false,
            workingTree: { files: [], insertions: 0, deletions: 0 },
            hasUpstream: false,
            aheadCount: 0,
            behindCount: 0,
            pr: null,
          }),
        [WS_METHODS.projectsCreateNew]: () => Effect.die("must not run for mobile"),
        [WS_METHODS.projectsEnsureScratch]: () => Effect.die("must not run for mobile"),
      });
      const reader = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handler, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
      );
      yield* reader[WS_METHODS.vcsRefreshStatus]({ cwd: "/repo", fetch: false });
      expect(
        yield* reader[WS_METHODS.vcsRefreshStatus]({ cwd: "/repo", fetch: true }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSourceControlWriteScope });

      const writer = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handler, RpcAuthorization.layer([AuthSourceControlWriteScope]))),
      );
      yield* writer[WS_METHODS.vcsRefreshStatus]({ cwd: "/repo", fetch: true });

      const phone = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            handler,
            RpcAuthorization.layer(
              [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              MOBILE_ACCESS_SUBJECT,
            ),
          ),
        ),
      );
      expect(
        yield* phone[WS_METHODS.projectsCreateNew]({ name: "x" }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
      expect(yield* phone[WS_METHODS.projectsEnsureScratch]({}).pipe(Effect.flip)).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
      });
    }).pipe(Effect.scoped),
);
