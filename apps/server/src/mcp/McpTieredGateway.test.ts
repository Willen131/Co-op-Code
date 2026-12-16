import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type MountedMcpProfile,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ThreadId,
} from "@coop-code/contracts";
import { COOP_TOOL_CALL_NAME, COOP_TOOL_HELP_NAME } from "@coop-code/shared/mcpToolPrewarm";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpTieredGateway from "./McpTieredGateway.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import { ApiDelegationToolkit } from "./toolkits/apiDelegation/tools.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { ReadonlyWebFetchToolkit } from "./toolkits/readonlyWebFetch.ts";
import { TokenDietExecToolkit, TokenDietReadOnlyToolkit } from "./toolkits/tokenDiet/tools.ts";
import { TaskPlanToolkit } from "./toolkits/taskPlan/tools.ts";

const environmentId = EnvironmentId.make("environment-tiered-test");

const makeClient = () =>
  McpSchema.McpServerClient.of({
    clientId: 1,
    clientCapabilities: {},
    clientInfo: { name: "tiered-test", version: "1.0.0" },
    protocolVersion: "2025-06-18",
    initializePayload: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "tiered-test", version: "1.0.0" },
    },
    getClient: Effect.die("unused"),
  });

const makeThreadScope = (options?: {
  readonly id?: string;
  readonly mountedProfile?: MountedMcpProfile;
  readonly readOnly?: boolean;
  readonly subagent?: boolean;
  readonly capabilities?: ReadonlyArray<McpInvocationContext.McpCapability>;
  readonly linkedEnvironments?: boolean;
  readonly forge?: boolean;
}): McpInvocationContext.McpThreadInvocationScope => {
  const id = options?.id ?? "tiered-1";
  return {
    environmentId,
    requestNamespace: `session-${id}`,
    thread: {
      threadId: ThreadId.make(`thread-${id}`),
      providerSessionId: `session-${id}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
      ...(options?.subagent === undefined ? {} : { subagent: options.subagent }),
      ...(options?.mountedProfile === undefined ? {} : { mountedProfile: options.mountedProfile }),
      ...(options?.readOnly === undefined ? {} : { readOnly: options.readOnly }),
    },
    client: undefined,
    capabilities: new Set(
      options?.capabilities ?? ["orchestration", "worktree", "pull-requests", "issues", "preview"],
    ),
    issuedAt: 1,
    ...(options?.linkedEnvironments === undefined
      ? {}
      : { linkedEnvironments: options.linkedEnvironments }),
    ...(options?.forge === undefined ? {} : { forge: options.forge }),
  };
};

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

it.effect("keeps gateway descriptors under 900B and tiered tool budgets within ceilings", () =>
  Effect.sync(() => {
    const help = McpTieredGateway.makeCoopToolHelpDescriptor();
    const call = McpTieredGateway.makeCoopToolCallDescriptor();
    const gatewayBytes = utf8Bytes(
      JSON.stringify(
        [help, call].map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      ),
    );
    expect(gatewayBytes).toBeLessThan(900);
    expect(help.description).toContain("unmounted");
    expect(help.description).toContain("directly");
    expect(call.description).toContain("unmounted");
    expect(call.description).toContain("directly");

    const allCoreToolDefs = {
      ...OrchestratorToolkit.tools,
      ...ApiDelegationToolkit.tools,
      ...TaskPlanToolkit.tools,
      ...MessageToolkit.tools,
      ...ReadonlyWebFetchToolkit.tools,
      ...TokenDietReadOnlyToolkit.tools,
      ...TokenDietExecToolkit.tools,
    };
    const serialized = (names: ReadonlySet<string>) =>
      [...names].map((name) => {
        const tool = allCoreToolDefs[name as keyof typeof allCoreToolDefs];
        return {
          name: tool.name,
          description: Tool.getDescription(tool),
          inputSchema: advertisedJsonSchema(tool),
        };
      });
    const leafBytes = utf8Bytes(
      JSON.stringify(serialized(McpTieredGateway.MCP_READONLY_LEAF_TOOL_NAMES)),
    );
    expect(leafBytes).toBeLessThanOrEqual(1_600);

    const coreAndGatewayBytes = utf8Bytes(
      JSON.stringify([
        ...serialized(McpTieredGateway.MCP_CORE_TOOL_NAMES),
        { name: help.name, description: help.description, inputSchema: help.inputSchema },
        { name: call.name, description: call.description, inputSchema: call.inputSchema },
      ]),
    );
    expect(coreAndGatewayBytes).toBeLessThanOrEqual(11_500);
    expect(McpTieredGateway.MCP_EXTENSION_GROUP_TOOLS.preview).toEqual([
      "html_preview",
      "html_render",
    ]);
    expect(McpTieredGateway.formatCompactToolSignature(call)).toContain(
      `${COOP_TOOL_CALL_NAME}(args: { tool: string; args?: Record<string, unknown> })`,
    );
  }),
);

it.effect(
  "filters listed tools accurately across readonly_leaf, smart_tiered, full_eager, and legacy scopes",
  () =>
    Effect.sync(() => {
      const sampleTools = [
        "task_plan",
        "send_to_user",
        "coop_web_fetch",
        "delegate_task",
        "api_delegate",
        "preview_open",
        "html_preview",
        "device_list",
        "schedule_task",
        "coop_environment_links",
        "pull_request_read",
        "watch_pull_request",
        COOP_TOOL_HELP_NAME,
        COOP_TOOL_CALL_NAME,
        "tool_search",
      ].map((name) => ({ name }));

      const listedNames = (
        input: Parameters<typeof McpTieredGateway.filterListedToolsForProfile>[1],
      ) =>
        McpTieredGateway.filterListedToolsForProfile(sampleTools, input).map((tool) => tool.name);

      expect(
        listedNames({
          scope: makeThreadScope({
            mountedProfile: { tier: "readonly_leaf", prewarmedGroups: [] },
            readOnly: true,
          }),
        }),
      ).toEqual(["task_plan", "send_to_user", "coop_web_fetch"]);

      expect(
        listedNames({
          scope: makeThreadScope({
            mountedProfile: { tier: "smart_tiered", prewarmedGroups: [] },
            capabilities: ["orchestration", "preview", "device"],
          }),
        }),
      ).toEqual([
        "task_plan",
        "send_to_user",
        "delegate_task",
        "api_delegate",
        COOP_TOOL_HELP_NAME,
        COOP_TOOL_CALL_NAME,
      ]);

      expect(
        listedNames({
          scope: makeThreadScope({
            mountedProfile: {
              tier: "smart_tiered",
              prewarmedGroups: ["browser", "preview", "devices"],
            },
            capabilities: ["orchestration", "preview"],
            subagent: true,
          }),
        }),
      ).toEqual([
        "task_plan",
        "send_to_user",
        "delegate_task",
        "preview_open",
        "html_preview",
        COOP_TOOL_HELP_NAME,
        COOP_TOOL_CALL_NAME,
      ]);

      expect(
        listedNames({
          scope: makeThreadScope({
            mountedProfile: { tier: "full_eager", prewarmedGroups: [] },
            capabilities: ["orchestration", "preview", "device"],
            linkedEnvironments: false,
            forge: false,
            subagent: true,
          }),
        }),
      ).toEqual([
        "task_plan",
        "send_to_user",
        "coop_web_fetch",
        "delegate_task",
        "preview_open",
        "html_preview",
        "device_list",
        "schedule_task",
      ]);

      const legacyNames = listedNames({ scope: makeThreadScope() });
      expect(legacyNames).not.toContain(COOP_TOOL_HELP_NAME);
      expect(legacyNames).not.toContain(COOP_TOOL_CALL_NAME);
      expect(legacyNames).toContain("schedule_task");

      const browserAndPreviewTools = [
        "preview_status",
        "preview_open",
        "coop_preview_close",
        "html_preview",
        "html_render",
        "device_list",
      ].map((name) => ({ name }));
      const listBrowserAndPreview = (
        input: Parameters<typeof McpTieredGateway.filterListedToolsForProfile>[1],
      ) =>
        McpTieredGateway.filterListedToolsForProfile(browserAndPreviewTools, input).map(
          (tool) => tool.name,
        );

      for (const prewarmedGroups of [["browser"], ["preview"]] as const) {
        expect(
          listBrowserAndPreview({
            scope: makeThreadScope({
              mountedProfile: { tier: "smart_tiered", prewarmedGroups: [...prewarmedGroups] },
              capabilities: ["orchestration", "preview", "device"],
            }),
          }),
        ).toEqual([
          "preview_status",
          "preview_open",
          "coop_preview_close",
          "html_preview",
          "html_render",
        ]);
      }

      expect(
        listBrowserAndPreview({
          scope: makeThreadScope({
            mountedProfile: { tier: "smart_tiered", prewarmedGroups: ["preview"] },
            capabilities: ["orchestration"],
          }),
        }),
      ).toEqual(["html_preview", "html_render"]);
    }),
);

it.effect(
  "enforces tiered tools/list and blocks readonly_leaf unauthorized calls over HTTP /mcp",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scopes = new Map<string, McpInvocationContext.McpThreadInvocationScope>([
          [
            "leafToken",
            makeThreadScope({
              id: "leaf",
              readOnly: true,
              mountedProfile: { tier: "readonly_leaf", prewarmedGroups: [] },
              capabilities: ["orchestration"],
            }),
          ],
          [
            "tieredToken",
            makeThreadScope({
              id: "tiered",
              mountedProfile: { tier: "smart_tiered", prewarmedGroups: ["browser"] },
              capabilities: ["orchestration", "preview"],
            }),
          ],
          [
            "eagerToken",
            makeThreadScope({
              id: "eager",
              mountedProfile: { tier: "full_eager", prewarmedGroups: [] },
              capabilities: ["orchestration", "preview"],
            }),
          ],
        ]);
        let reviewing = false;
        const parentThreadId = ThreadId.make("thread-tiered");
        const childThreadId = ThreadId.make("thread-review-target");
        const DemoToolkit = Toolkit.make(
          Tool.make("coop_child_approval", {
            description: "Review child approvals.",
            dependencies: [
              McpInvocationContext.McpInvocationContext,
              ThreadManagementService.ThreadManagementService,
            ],
            success: Schema.Struct({ ok: Schema.Boolean }),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
          Tool.make("task_plan", {
            description: "Update task plan.",
            success: Schema.Struct({ ok: Schema.Boolean }),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
          Tool.make("delegate_task", {
            description: "Delegate work.",
            success: Schema.Struct({ ok: Schema.Boolean }),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
          Tool.make("preview_open", {
            description: "Open preview tab.",
            success: Schema.Struct({ ok: Schema.Boolean }),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
          Tool.make("schedule_task", {
            description: "Schedule recurring work.",
            success: Schema.Struct({ ok: Schema.Boolean }),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
        );
        const ok = McpToolAccess.reads(() => Effect.succeed({ ok: true }));
        const serverLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(
            McpHttpServer.toolkitRegistration(
              DemoToolkit,
              McpToolAccess.toLayer(DemoToolkit, {
                coop_child_approval: McpToolAccess.actsAsCaller(() => Effect.succeed({ ok: true })),
                task_plan: ok,
                delegate_task: ok,
                preview_open: ok,
                schedule_task: ok,
              }),
            ),
            McpHttpServer.layerGatewayTools,
            McpHttpServer.layerTieredToolVisibility,
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadRecords: (id) =>
                Effect.succeed(
                  (id === parentThreadId
                    ? {
                        subagents: [
                          {
                            origin: "app_owned",
                            childThreadId,
                            approvalDelegation: "parent",
                            status: "running",
                            result: null,
                          },
                        ],
                      }
                    : {
                        thread: { lineage: { parentThreadId, relationshipToParent: "subagent" } },
                        runtimeRequests: [
                          {
                            status: "pending",
                            parentReview: {
                              parentThreadId,
                              status: reviewing ? "reviewing" : "escalated",
                            },
                          },
                        ],
                      }) as never,
                ),
            }),
          ),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) => Effect.succeed(scopes.get(token)),
            }),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const openSession = (token: string) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
            };
            const init = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            const rpc = (method: string, params: object) =>
              httpClient
                .post("/mcp", {
                  headers: {
                    ...headers,
                    "mcp-session-id": init.headers["mcp-session-id"]!,
                    "mcp-protocol-version": "2025-06-18",
                  },
                  body: HttpBody.text(
                    JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                    "application/json",
                  ),
                })
                .pipe(Effect.flatMap((response) => response.json));
            return {
              listed: rpc("tools/list", {}).pipe(
                Effect.map((body) =>
                  (body as { result: { tools: ReadonlyArray<{ name: string }> } }).result.tools
                    .map((tool) => tool.name)
                    .sort(),
                ),
              ),
              call: (name: string, args: object) => rpc("tools/call", { name, arguments: args }),
            };
          });

        const leaf = yield* openSession("leafToken");
        const tiered = yield* openSession("tieredToken");
        const eager = yield* openSession("eagerToken");

        expect(yield* leaf.listed).toEqual(["task_plan"]);
        expect(yield* tiered.listed).toEqual([
          COOP_TOOL_CALL_NAME,
          COOP_TOOL_HELP_NAME,
          "delegate_task",
          "preview_open",
          "task_plan",
        ]);
        reviewing = true;
        expect(yield* tiered.listed).toContain("coop_child_approval");
        reviewing = false;
        expect(yield* tiered.listed).not.toContain("coop_child_approval");
        expect(yield* eager.listed).toEqual([
          "coop_child_approval",
          "delegate_task",
          "preview_open",
          "schedule_task",
          "task_plan",
        ]);

        const leafAllowed = (yield* leaf.call("task_plan", {})) as {
          result?: { isError?: boolean; structuredContent?: unknown };
        };
        expect(leafAllowed.result?.isError).toBe(false);
        expect(leafAllowed.result?.structuredContent).toEqual({ ok: true });

        const leafDirectBlocked = (yield* leaf.call("delegate_task", {})) as {
          error?: { code?: number; message?: string };
        };
        expect(leafDirectBlocked.error).toBeDefined();

        const leafGatewayBlocked = (yield* leaf.call(COOP_TOOL_CALL_NAME, {
          tool: "delegate_task",
          args: {},
        })) as { error?: { code?: number; message?: string } };
        expect(leafGatewayBlocked.error).toBeDefined();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "supports direct coop_tool_call with prefix stripping, access guards, and inline TS signature self-healing",
  () =>
    Effect.gen(function* () {
      const SampleToolkit = Toolkit.make(
        Tool.make("preview_open", {
          description: "Open a URL in the preview browser.",
          parameters: Schema.Struct({
            url: Schema.String,
            tabId: Schema.optional(Schema.String),
          }),
          success: Schema.Struct({ openedUrl: Schema.String }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        }),
        Tool.make("device_list", {
          description: "List available simulator devices.",
          success: Schema.Struct({ devices: Schema.Array(Schema.String) }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        }),
        Tool.make("api_delegate", {
          description: "Delegate to expert API.",
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        }),
      );
      const layer = Layer.mergeAll(
        McpHttpServer.toolkitRegistration(
          SampleToolkit,
          McpToolAccess.toLayer(SampleToolkit, {
            preview_open: McpToolAccess.reads(({ url }) => Effect.succeed({ openedUrl: url })),
            device_list: McpToolAccess.reads(() => Effect.succeed({ devices: ["sim-1"] })),
            api_delegate: McpToolAccess.reads(() => Effect.succeed({ ok: true })),
          }),
        ),
        McpHttpServer.layerGatewayTools,
      ).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
      );

      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const client = makeClient();
        const invoke = (
          scope: McpInvocationContext.McpInvocationScope,
          name: string,
          args: Record<string, unknown>,
        ) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

        const mainScope = makeThreadScope({
          mountedProfile: { tier: "smart_tiered", prewarmedGroups: [] },
          capabilities: ["orchestration", "preview"],
        });

        const direct = yield* invoke(mainScope, COOP_TOOL_CALL_NAME, {
          tool: "mcp__coop-code__preview_open",
          args: { url: "http://localhost:3000" },
        });
        expect(direct.isError).toBe(false);
        expect(direct.structuredContent).toEqual({ openedUrl: "http://localhost:3000" });

        const prefixedDisplay = yield* invoke(mainScope, COOP_TOOL_CALL_NAME, {
          tool: "Co-op Code preview_open",
          args: { url: "http://localhost:4000" },
        });
        expect(prefixedDisplay.isError).toBe(false);
        expect(prefixedDisplay.structuredContent).toEqual({ openedUrl: "http://localhost:4000" });

        const badParams = yield* invoke(mainScope, COOP_TOOL_CALL_NAME, {
          tool: "preview_open",
          args: { wrongField: 123 },
        });
        expect(badParams.isError).toBe(true);
        const badParamsText =
          badParams.content[0]?.type === "text" ? badParams.content[0].text : "";
        expect(badParamsText).toContain("Expected signature:");
        expect(badParamsText).toContain("preview_open(args: { url: string; tabId?: string })");

        const unknownTool = yield* invoke(mainScope, COOP_TOOL_CALL_NAME, {
          tool: "preview_opn",
          args: {},
        });
        expect(unknownTool.isError).toBe(true);
        const unknownText =
          unknownTool.content[0]?.type === "text" ? unknownTool.content[0].text : "";
        expect(unknownText).toContain("Did you mean:");
        expect(unknownText).toContain("preview_open(args: { url: string; tabId?: string })");

        const recursive = yield* invoke(mainScope, COOP_TOOL_CALL_NAME, {
          tool: COOP_TOOL_CALL_NAME,
          args: { tool: "preview_open" },
        });
        expect(recursive.isError).toBe(true);
        expect(recursive.structuredContent).toMatchObject({ error: { code: "invalid_request" } });

        const missingDeviceCap = yield* invoke(mainScope, COOP_TOOL_CALL_NAME, {
          tool: "device_list",
          args: {},
        });
        expect(missingDeviceCap.isError).toBe(true);
        expect(missingDeviceCap.structuredContent).toMatchObject({
          error: { code: "capability_denied" },
        });

        const subagentScope = makeThreadScope({
          mountedProfile: { tier: "smart_tiered", prewarmedGroups: [] },
          subagent: true,
          capabilities: ["orchestration", "preview"],
        });
        const subagentBlocked = yield* invoke(subagentScope, COOP_TOOL_CALL_NAME, {
          tool: "api_delegate",
          args: {},
        });
        expect(subagentBlocked.isError).toBe(true);
        expect(subagentBlocked.structuredContent).toMatchObject({
          error: { code: "capability_denied" },
        });

        const helpBrowser = yield* invoke(mainScope, COOP_TOOL_HELP_NAME, { group: "browser" });
        expect(helpBrowser.isError).toBe(false);
        const helpText = helpBrowser.content[0]?.type === "text" ? helpBrowser.content[0].text : "";
        expect(helpText).toContain("preview_open(args: { url: string; tabId?: string })");
        expect(helpText).not.toContain('"properties"');

        const leafScope = makeThreadScope({
          mountedProfile: { tier: "readonly_leaf", prewarmedGroups: [] },
          readOnly: true,
          capabilities: ["orchestration"],
        });
        const leafHelp = yield* invoke(leafScope, COOP_TOOL_HELP_NAME, { group: "all" });
        expect(leafHelp.isError).toBe(true);
        expect(leafHelp.structuredContent).toMatchObject({ error: { code: "capability_denied" } });
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "preserves preview_snapshot image blocks verbatim when forwarded through coop_tool_call",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const layer = Layer.mergeAll(
          McpHttpServer.layerPreviewToolkit,
          McpHttpServer.layerGatewayTools,
        ).pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provideMerge(PreviewAutomationBroker.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "coop-mcp-tiered-gateway-test-" }),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
          const connected = yield* Deferred.make<void>();
          const events = yield* broker.connect({
            clientId: "gateway-preview-client",
            environmentId,
          });
          yield* Stream.runForEach(events, (event) => {
            if (event.type === "connected") return Deferred.succeed(connected, undefined);
            return broker.respond({
              clientId: "gateway-preview-client",
              connectionId: event.connectionId,
              requestId: event.request.requestId,
              ok: true,
              result: {
                url: "http://example.test/",
                title: "Example",
                loading: false,
                visibleText: "Hello",
                interactiveElements: [],
                accessibilityTree: {},
                consoleEntries: [],
                networkEntries: [],
                actionTimeline: [],
                screenshot: {
                  mimeType: "image/png",
                  data: Buffer.from("fake-png-bytes").toString("base64"),
                  width: 32,
                  height: 16,
                },
              },
            });
          }).pipe(Effect.forkScoped);
          yield* Deferred.await(connected);

          const server = yield* McpServer.McpServer;
          const scope = makeThreadScope({
            mountedProfile: { tier: "smart_tiered", prewarmedGroups: [] },
            capabilities: ["orchestration", "preview"],
          });
          const client = makeClient();
          const result = yield* server
            .callTool({
              name: COOP_TOOL_CALL_NAME,
              arguments: { tool: "preview_snapshot", args: { includeImage: true } },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

          expect(result.isError).toBe(false);
          const imageBlock = result.content.find(
            (block): block is Extract<typeof block, { readonly type: "image" }> =>
              block.type === "image",
          );
          expect(imageBlock).toBeDefined();
          expect(imageBlock?.mimeType).toBe("image/png");
          expect(Buffer.from(imageBlock!.data).toString("utf8")).toBe("fake-png-bytes");

          const invalidSnapshot = yield* server
            .callTool({
              name: COOP_TOOL_CALL_NAME,
              arguments: { tool: "preview_snapshot", args: { unknownFlag: true } },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
          expect(invalidSnapshot.isError).toBe(true);
          const errText =
            invalidSnapshot.content[0]?.type === "text" ? invalidSnapshot.content[0].text : "";
          expect(errText).toContain("Expected signature:");
          expect(errText).toContain("preview_snapshot(");
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it("surfaces child approvals only to the reviewing smart parent", () => {
  const toolName = "coop_child_approval";
  const mountedProfile = { tier: "smart_tiered", prewarmedGroups: [] } as const;
  const scope = makeThreadScope({ mountedProfile });
  expect(McpTieredGateway.isToolVisibleForProfile({ toolName, scope })).toBe(false);
  const active = { ...scope, thread: { ...scope.thread, hasChildApproval: true } };
  expect(McpTieredGateway.isToolVisibleForProfile({ toolName, scope: active })).toBe(true);
  for (const overrides of [{ readOnly: true }, { subagent: true }, { hasThreadCaller: false }]) {
    expect(
      McpTieredGateway.isToolPermittedForScope({ toolName, scope: active, ...overrides }),
    ).toBe(false);
  }
});
