import {
  MCP_EXTENSION_TOOL_GROUPS,
  type McpExtensionToolGroup,
  type MountedMcpProfile,
} from "@coop-code/contracts";
import {
  COOP_TOOL_CALL_NAME,
  COOP_TOOL_HELP_NAME,
  stripCoopToolPrefix,
} from "@coop-code/shared/mcpToolPrewarm";
import * as Context from "effect/Context";
import * as Predicate from "effect/Predicate";
import { McpSchema } from "effect/ai";

import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolExposure from "./McpToolExposure.ts";

export const MCP_READONLY_LEAF_TOOL_NAMES: ReadonlySet<string> = new Set([
  "task_plan",
  "send_to_user",
  "coop_web_fetch",
  "coop_expand_ref",
]);

export const MCP_CORE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "task_cancel",
  "api_delegate",
  "task_plan",
  "request_secret",
  "send_to_user",
  "coop_background_wait",
  "coop_expand_ref",
  "coop_smart_exec",
]);

export const MCP_GATEWAY_TOOL_NAMES: ReadonlySet<string> = new Set([
  COOP_TOOL_HELP_NAME,
  COOP_TOOL_CALL_NAME,
]);

export const MCP_EXTENSION_GROUP_TOOLS: Readonly<
  Record<McpExtensionToolGroup, ReadonlyArray<string>>
> = {
  browser: [
    "preview_status",
    "preview_open",
    "preview_dialog",
    "preview_navigate",
    "preview_resize",
    "preview_set_appearance",
    "preview_snapshot",
    "preview_act",
    "preview_evaluate",
    "preview_wait_for",
    "preview_recording_start",
    "preview_recording_stop",
    "coop_preview_list",
    "coop_preview_close",
  ],
  preview: ["html_preview", "html_render"],
  devices: ["device_list", "device_open", "device_screenshot", "device_close"],
};

const EXTENSION_GROUP_TOOL_SETS: Readonly<Record<McpExtensionToolGroup, ReadonlySet<string>>> = {
  browser: new Set(MCP_EXTENSION_GROUP_TOOLS.browser),
  preview: new Set(MCP_EXTENSION_GROUP_TOOLS.preview),
  devices: new Set(MCP_EXTENSION_GROUP_TOOLS.devices),
};

const BROWSER_CAPABILITY_TOOLS = EXTENSION_GROUP_TOOL_SETS.browser;
const DEVICE_CAPABILITY_TOOLS = EXTENSION_GROUP_TOOL_SETS.devices;
const SUBAGENT_HIDDEN_TOOLS: ReadonlySet<string> = new Set([
  "coop_child_approval",
  "api_delegate",
  "watch_pull_request",
  "unwatch_pull_request",
]);
const LINKS_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "coop_environment_links",
  "coop_environment_link",
  "coop_environment_unlink",
]);
const FORGE_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "pull_request_read",
  "pull_request_list",
  "pull_request_create",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "pull_request_merge",
  "ci_logs",
  "ci_rerun",
]);

export interface ToolVisibilityScopeInput {
  readonly capabilities?: ReadonlySet<string> | undefined;
  readonly subagent?: boolean | undefined;
  readonly linkedEnvironments?: boolean | undefined;
  readonly forge?: boolean | undefined;
  readonly readOnly?: boolean | undefined;
  readonly mountedProfile?: MountedMcpProfile | undefined;
  readonly hasThreadCaller?: boolean | undefined;
}

export interface ToolVisibilityInput extends ToolVisibilityScopeInput {
  readonly toolName: string;
  readonly scope?: McpInvocationContext.McpInvocationScope | undefined;
  readonly annotations?: Context.Context<never> | undefined;
}

export const isReadOnlyLeafScope = (
  scope: Pick<McpInvocationContext.McpInvocationScope, "thread"> | undefined,
): boolean =>
  scope?.thread?.readOnly === true || scope?.thread?.mountedProfile?.tier === "readonly_leaf";

const resolveVisibilityState = (input: ToolVisibilityInput) => {
  const scope = input.scope;
  const hasThreadCaller =
    input.hasThreadCaller ?? (scope !== undefined ? scope.thread !== undefined : true);
  const readOnly = input.readOnly ?? scope?.thread?.readOnly === true;
  const mountedProfile: MountedMcpProfile | undefined = readOnly
    ? { tier: "readonly_leaf", prewarmedGroups: [] }
    : (input.mountedProfile ?? scope?.thread?.mountedProfile);
  return {
    hasThreadCaller,
    readOnly,
    mountedProfile,
    capabilities: input.capabilities ?? scope?.capabilities,
    subagent: input.subagent ?? scope?.thread?.subagent === true,
    linkedEnvironments: input.linkedEnvironments ?? scope?.linkedEnvironments,
    forge: input.forge ?? scope?.forge,
  };
};

export const isToolPermittedForScope = (input: ToolVisibilityInput): boolean => {
  const state = resolveVisibilityState(input);
  const { toolName } = input;
  if (toolName === "coop_child_approval" && !state.hasThreadCaller) return false;
  if (state.readOnly || state.mountedProfile?.tier === "readonly_leaf") {
    return MCP_READONLY_LEAF_TOOL_NAMES.has(toolName);
  }
  if (MCP_GATEWAY_TOOL_NAMES.has(toolName) || toolName === McpToolExposure.TOOL_SEARCH) {
    return state.hasThreadCaller;
  }
  if (BROWSER_CAPABILITY_TOOLS.has(toolName) && state.capabilities !== undefined) {
    if (!state.capabilities.has("preview")) return false;
  }
  if (DEVICE_CAPABILITY_TOOLS.has(toolName) && state.capabilities !== undefined) {
    if (!state.capabilities.has("device")) return false;
  }
  if (state.subagent && SUBAGENT_HIDDEN_TOOLS.has(toolName)) return false;
  if (state.linkedEnvironments === false && LINKS_ONLY_TOOLS.has(toolName)) return false;
  if (state.forge === false && FORGE_ONLY_TOOLS.has(toolName)) return false;
  if (input.annotations !== undefined) {
    const enabledWhen = Context.getOrUndefined(input.annotations, McpSchema.EnabledWhen);
    if (!state.hasThreadCaller && enabledWhen === McpInvocationContext.hiddenFromOutsideClients) {
      return false;
    }
    if (state.subagent && enabledWhen === McpInvocationContext.hiddenFromSubagents) return false;
    if (
      state.linkedEnvironments === false &&
      enabledWhen === McpInvocationContext.hiddenWhileLinksOff
    ) {
      return false;
    }
    if (state.forge === false && enabledWhen === McpInvocationContext.hiddenWithoutForge) {
      return false;
    }
  }
  return true;
};

export const isToolVisibleForProfile = (input: ToolVisibilityInput): boolean => {
  const state = resolveVisibilityState(input);
  const { toolName } = input;
  if (toolName === "coop_child_approval") {
    return (
      isToolPermittedForScope(input) &&
      (state.mountedProfile?.tier !== "smart_tiered" ||
        input.scope?.thread?.hasChildApproval === true)
    );
  }
  if (state.mountedProfile === undefined) {
    return !MCP_GATEWAY_TOOL_NAMES.has(toolName);
  }
  if (state.mountedProfile.tier === "readonly_leaf") {
    return MCP_READONLY_LEAF_TOOL_NAMES.has(toolName);
  }
  if (toolName === McpToolExposure.TOOL_SEARCH) return false;
  if (state.mountedProfile.tier === "full_eager") {
    if (MCP_GATEWAY_TOOL_NAMES.has(toolName)) return false;
    return isToolPermittedForScope(input);
  }
  if (MCP_GATEWAY_TOOL_NAMES.has(toolName)) {
    return state.hasThreadCaller;
  }
  if (!isToolPermittedForScope(input)) return false;
  if (MCP_CORE_TOOL_NAMES.has(toolName)) return true;
  const hasBrowserOrPreview = state.mountedProfile.prewarmedGroups.some(
    (group) => group === "browser" || group === "preview",
  );
  if (
    hasBrowserOrPreview &&
    (EXTENSION_GROUP_TOOL_SETS.browser.has(toolName) ||
      EXTENSION_GROUP_TOOL_SETS.preview.has(toolName))
  ) {
    return true;
  }
  for (const group of state.mountedProfile.prewarmedGroups) {
    if (EXTENSION_GROUP_TOOL_SETS[group].has(toolName)) return true;
  }
  return false;
};

type ToolEntryLike =
  | { readonly name: string }
  | {
      readonly tool: { readonly name: string };
      readonly annotations?: Context.Context<never>;
    };

export const filterListedToolsForProfile = <T extends ToolEntryLike>(
  tools: ReadonlyArray<T>,
  input: ToolVisibilityScopeInput & {
    readonly scope?: McpInvocationContext.McpInvocationScope | undefined;
  },
): ReadonlyArray<T> =>
  tools.filter((entry) => {
    const toolName = "name" in entry ? entry.name : entry.tool.name;
    const annotations = "annotations" in entry ? entry.annotations : undefined;
    return isToolVisibleForProfile({ ...input, toolName, annotations });
  });

export interface CompactToolLike {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema?: unknown;
}

const MAX_SCHEMA_DEPTH = 4;
const MAX_ENUM_LITERALS = 12;
const MAX_DESCRIPTION_CHARS = 90;

const renderJsonSchemaType = (schema: unknown, depth: number): string => {
  if (!Predicate.isObject(schema) || depth > MAX_SCHEMA_DEPTH) return "unknown";
  if ("const" in schema) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const shown = schema.enum.slice(0, MAX_ENUM_LITERALS).map((value) => JSON.stringify(value));
    if (schema.enum.length > MAX_ENUM_LITERALS) shown.push("...");
    return shown.join(" | ");
  }
  const unionBranches = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined;
  if (unionBranches !== undefined && unionBranches.length > 0) {
    const rendered = [
      ...new Set(unionBranches.map((branch) => renderJsonSchemaType(branch, depth + 1))),
    ];
    return rendered.join(" | ");
  }
  const typeValue = schema.type;
  if (Array.isArray(typeValue)) {
    return typeValue.map((item) => (item === "integer" ? "number" : String(item))).join(" | ");
  }
  if (typeValue === "string" || typeValue === "boolean" || typeValue === "null") return typeValue;
  if (typeValue === "number" || typeValue === "integer") return "number";
  if (typeValue === "array") {
    const itemType = renderJsonSchemaType(schema.items, depth + 1);
    return itemType.includes(" | ") ? `(${itemType})[]` : `${itemType}[]`;
  }
  if (typeValue === "object" || Predicate.isObject(schema.properties)) {
    const properties = Predicate.isObject(schema.properties) ? schema.properties : undefined;
    const entries = properties ? Object.entries(properties) : [];
    if (entries.length > 0) {
      const required = new Set(Array.isArray(schema.required) ? schema.required : []);
      const fields = entries.map(
        ([key, value]) =>
          `${key}${required.has(key) ? "" : "?"}: ${renderJsonSchemaType(value, depth + 1)}`,
      );
      return `{ ${fields.join("; ")} }`;
    }
    if (Predicate.isObject(schema.additionalProperties)) {
      return `Record<string, ${renderJsonSchemaType(schema.additionalProperties, depth + 1)}>`;
    }
    return "Record<string, unknown>";
  }
  return "unknown";
};

const summarizeDescription = (description: string | undefined): string => {
  if (!description) return "";
  const collapsed = description.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_DESCRIPTION_CHARS) return collapsed;
  const sentenceEnd = collapsed.indexOf(". ");
  if (sentenceEnd > 16 && sentenceEnd + 1 <= MAX_DESCRIPTION_CHARS) {
    return collapsed.slice(0, sentenceEnd + 1);
  }
  return `${collapsed.slice(0, MAX_DESCRIPTION_CHARS - 3).trimEnd()}...`;
};

export const formatCompactToolSignature = (tool: CompactToolLike): string => {
  const schema = tool.inputSchema;
  let params = "";
  if (Predicate.isObject(schema) && Predicate.isObject(schema.properties)) {
    const entries = Object.entries(schema.properties);
    if (entries.length > 0) {
      const required = new Set(Array.isArray(schema.required) ? schema.required : []);
      const fields = entries.map(
        ([key, value]) =>
          `${key}${required.has(key) ? "" : "?"}: ${renderJsonSchemaType(value, 1)}`,
      );
      params = `args: { ${fields.join("; ")} }`;
    }
  }
  const comment = summarizeDescription(tool.description);
  return comment.length > 0 ? `${tool.name}(${params}) // ${comment}` : `${tool.name}(${params})`;
};

const levenshtein = (a: string, b: string): number => {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, index) => index);
  for (let i = 1; i <= m; i++) {
    const curr = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = curr;
  }
  return prev[n]!;
};

const findClosestToolNames = (
  requestedName: string,
  candidates: ReadonlyArray<{ readonly name: string }>,
  limit = 3,
): ReadonlyArray<string> => {
  const target = stripCoopToolPrefix(requestedName).toLowerCase();
  if (target.length === 0) return [];
  const targetTokens = new Set(target.split(/[^a-z0-9]+/u).filter(Boolean));
  return candidates
    .map(({ name }) => {
      const lower = name.toLowerCase();
      const tokens = lower.split(/[^a-z0-9]+/u).filter(Boolean);
      let score = 0;
      if (lower.includes(target) || target.includes(lower)) score += 6;
      for (const token of tokens) {
        if (targetTokens.has(token)) score += 3;
      }
      const dist = levenshtein(target, lower);
      const maxLen = Math.max(target.length, lower.length);
      const similarity = maxLen > 0 ? 1 - dist / maxLen : 0;
      if (similarity >= 0.45) score += similarity * 5;
      return { name, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.name.localeCompare(right.name))
    .slice(0, limit)
    .map((entry) => entry.name);
};

export type ToolHelpGroup = McpExtensionToolGroup | "all";

export interface ToolHelpQuery {
  readonly group?: ToolHelpGroup | undefined;
  readonly tools?: ReadonlyArray<string> | undefined;
}

const GROUP_USAGE_RULES: Readonly<Record<McpExtensionToolGroup, string>> = {
  browser:
    "Rules: Use preview_* only when browser work or a page/tab was requested. Call preview_status first, then preview_open if no tab can be automated. Prefer snapshot locators over coordinates. Close tabs you opened unless the user asked for or uses them. Switch browsers only if unsupported or two calls fail on one step (quote the error). Call directly via coop_tool_call({ tool, args }).",
  preview:
    "Rules: Use html_preview then html_render to show charts or visuals inline (pass an HTML file path or inline HTML; never start a server). For an image to export or send elsewhere, write a .png file instead of html_render. Call directly via coop_tool_call({ tool, args }).",
  devices:
    "Rules: For iOS Simulator or Android Emulator tasks, call device_list (unless you already have hostId and id), then device_open to get the bound agent-device command (use it for launch/tap/type/recording; open <app> before snapshot/input), and device_screenshot to inspect the screen. Never drive UI via raw simctl/idb/adb/ssh unless the user explicitly asks. Call directly via coop_tool_call({ tool, args }).",
};

type HelpToolInput =
  | CompactToolLike
  | {
      readonly tool: CompactToolLike;
      readonly annotations?: Context.Context<never>;
    };

const normalizeHelpEntry = (entry: HelpToolInput) =>
  "tool" in entry
    ? { tool: entry.tool, annotations: entry.annotations }
    : { tool: entry, annotations: undefined };

const isExtensionGroup = (value: unknown): value is McpExtensionToolGroup =>
  typeof value === "string" && (MCP_EXTENSION_TOOL_GROUPS as ReadonlyArray<string>).includes(value);

export const formatToolHelpOutput = (
  tools: ReadonlyArray<HelpToolInput>,
  query: ToolHelpQuery = {},
  scope?: McpInvocationContext.McpInvocationScope,
): string => {
  const permitted = tools
    .map(normalizeHelpEntry)
    .filter(
      ({ tool, annotations }) =>
        !MCP_GATEWAY_TOOL_NAMES.has(tool.name) &&
        tool.name !== McpToolExposure.TOOL_SEARCH &&
        isToolPermittedForScope({ toolName: tool.name, scope, annotations }),
    )
    .map(({ tool }) => tool);
  const byName = new Map(permitted.map((tool) => [tool.name, tool]));

  if (query.tools && query.tools.length > 0) {
    const lines: Array<string> = [];
    const missing: Array<string> = [];
    for (const rawName of query.tools) {
      const normalized = stripCoopToolPrefix(rawName);
      const found = byName.get(normalized);
      if (found) {
        lines.push(formatCompactToolSignature(found));
      } else if (normalized.length > 0) {
        missing.push(normalized);
      }
    }
    if (missing.length > 0) {
      const suggestions = [
        ...new Set(missing.flatMap((name) => findClosestToolNames(name, permitted, 2))),
      ];
      lines.push(`Unavailable or unknown: ${missing.join(", ")}.`);
      if (suggestions.length > 0) {
        lines.push("Closest available:");
        for (const name of suggestions) {
          const found = byName.get(name);
          if (found) lines.push(formatCompactToolSignature(found));
        }
      }
    }
    return lines.join("\n");
  }

  if (isExtensionGroup(query.group)) {
    const groupTools = MCP_EXTENSION_GROUP_TOOLS[query.group]
      .map((name) => byName.get(name))
      .filter((tool): tool is CompactToolLike => tool !== undefined);
    if (groupTools.length === 0) {
      return `## ${query.group}\nNo ${query.group} tools are enabled for this session.`;
    }
    return [
      `## ${query.group}`,
      GROUP_USAGE_RULES[query.group],
      ...groupTools.map(formatCompactToolSignature),
    ].join("\n");
  }

  const sections: Array<string> = [];
  const placed = new Set<string>();
  const coreTools = permitted.filter((tool) => MCP_CORE_TOOL_NAMES.has(tool.name));
  if (coreTools.length > 0) {
    for (const tool of coreTools) placed.add(tool.name);
    sections.push(["## core", ...coreTools.map(formatCompactToolSignature)].join("\n"));
  }
  for (const group of MCP_EXTENSION_TOOL_GROUPS) {
    const groupTools = MCP_EXTENSION_GROUP_TOOLS[group]
      .map((name) => byName.get(name))
      .filter((tool): tool is CompactToolLike => tool !== undefined);
    if (groupTools.length === 0) continue;
    for (const tool of groupTools) placed.add(tool.name);
    sections.push(
      [`## ${group}`, GROUP_USAGE_RULES[group], ...groupTools.map(formatCompactToolSignature)].join(
        "\n",
      ),
    );
  }
  const otherTools = permitted
    .filter((tool) => !placed.has(tool.name))
    .sort((left, right) => left.name.localeCompare(right.name));
  if (otherTools.length > 0) {
    sections.push(["## other", ...otherTools.map(formatCompactToolSignature)].join("\n"));
  }
  return sections.join("\n\n");
};

export const makeCoopToolHelpDescriptor = (): McpSchema.Tool =>
  new McpSchema.Tool({
    name: COOP_TOOL_HELP_NAME,
    description:
      "Inspect compact TS signatures for unmounted Co-op Code extension tools only; call already-mounted top-level tools directly without calling this.",
    inputSchema: {
      type: "object",
      properties: {
        group: {
          type: "string",
          enum: ["browser", "preview", "devices", "all"],
        },
        tools: {
          type: "array",
          items: { type: "string" },
        },
      },
    },
    annotations: {
      title: "Inspect Co-op Code tool signatures",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  });

export const makeCoopToolCallDescriptor = (): McpSchema.Tool =>
  new McpSchema.Tool({
    name: COOP_TOOL_CALL_NAME,
    description:
      "Invoke an unmounted Co-op Code extension tool by name and args (no prior help needed); call already-mounted top-level tools directly instead.",
    inputSchema: {
      type: "object",
      properties: {
        tool: { type: "string" },
        args: { type: "object" },
      },
      required: ["tool"],
    },
    annotations: {
      title: "Call a Co-op Code tool",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  });

export const makeGatewayErrorResult = (code: string, message: string): McpSchema.CallToolResult =>
  new McpSchema.CallToolResult({
    isError: true,
    structuredContent: { error: { code, message } },
    content: [{ type: "text", text: message }],
  });

export const parseCoopToolHelpArgs = (
  payload: unknown,
):
  | { readonly ok: true; readonly query: ToolHelpQuery }
  | { readonly ok: false; readonly message: string } => {
  if (payload === undefined || payload === null) return { ok: true, query: {} };
  if (!Predicate.isObject(payload) || Array.isArray(payload)) {
    return {
      ok: false,
      message: `Invalid arguments for ${COOP_TOOL_HELP_NAME}: expected an object with optional group ("browser"|"preview"|"devices"|"all") or tools (string[]).`,
    };
  }
  const rawGroup = payload.group;
  let group: ToolHelpGroup | undefined;
  if (rawGroup !== undefined && rawGroup !== null) {
    if (rawGroup !== "all" && !isExtensionGroup(rawGroup)) {
      return {
        ok: false,
        message: `Invalid group ${JSON.stringify(rawGroup)}. Expected one of: "browser", "preview", "devices", "all".`,
      };
    }
    group = rawGroup;
  }
  const rawTools = payload.tools;
  let tools: ReadonlyArray<string> | undefined;
  if (rawTools !== undefined && rawTools !== null) {
    if (!Array.isArray(rawTools) || rawTools.some((item) => typeof item !== "string")) {
      return {
        ok: false,
        message: `Invalid tools argument for ${COOP_TOOL_HELP_NAME}: expected string[].`,
      };
    }
    tools = rawTools;
  }
  return { ok: true, query: { group, tools } };
};

export const parseCoopToolCallArgs = (
  payload: unknown,
):
  | { readonly ok: true; readonly targetName: string; readonly args: Record<string, unknown> }
  | { readonly ok: false; readonly targetName?: string; readonly message: string } => {
  if (!Predicate.isObject(payload) || Array.isArray(payload)) {
    return {
      ok: false,
      message: `Invalid arguments for ${COOP_TOOL_CALL_NAME}: expected { tool: string; args?: Record<string, unknown> }.`,
    };
  }
  const rawTool = payload.tool;
  if (typeof rawTool !== "string" || rawTool.trim().length === 0) {
    return {
      ok: false,
      message: `Missing required string argument "tool" for ${COOP_TOOL_CALL_NAME}.`,
    };
  }
  const targetName = stripCoopToolPrefix(rawTool);
  const rawArgs = payload.args;
  if (rawArgs === undefined || rawArgs === null) {
    return { ok: true, targetName, args: {} };
  }
  if (!Predicate.isObject(rawArgs) || Array.isArray(rawArgs)) {
    return {
      ok: false,
      targetName,
      message: `Invalid "args" for ${targetName}: expected a JSON object.`,
    };
  }
  return { ok: true, targetName, args: rawArgs as Record<string, unknown> };
};

export const checkGatewayTargetAccess = (
  targetName: string,
  scope: McpInvocationContext.McpInvocationScope,
  annotations?: Context.Context<never>,
): { readonly code: string; readonly message: string } | undefined => {
  if (scope.thread === undefined) {
    return {
      code: "thread_credential_required",
      message: `${COOP_TOOL_CALL_NAME} requires a Co-op Code thread credential.`,
    };
  }
  if (isReadOnlyLeafScope(scope)) {
    return {
      code: "capability_denied",
      message: "Read-only leaf sessions cannot invoke tools through the tiered gateway.",
    };
  }
  if (MCP_GATEWAY_TOOL_NAMES.has(targetName) || targetName === McpToolExposure.TOOL_SEARCH) {
    return {
      code: "invalid_request",
      message: `Recursive gateway call to "${targetName}" is not allowed.`,
    };
  }
  if (BROWSER_CAPABILITY_TOOLS.has(targetName) && !scope.capabilities.has("preview")) {
    return {
      code: "capability_denied",
      message: `Tool "${targetName}" requires the "preview" browser capability, which is disabled for this session.`,
    };
  }
  if (DEVICE_CAPABILITY_TOOLS.has(targetName) && !scope.capabilities.has("device")) {
    return {
      code: "capability_denied",
      message: `Tool "${targetName}" requires the "device" capability, which is disabled for this session.`,
    };
  }
  if (scope.thread.subagent === true && SUBAGENT_HIDDEN_TOOLS.has(targetName)) {
    return {
      code: "capability_denied",
      message: `Tool "${targetName}" is not available to delegated subagent sessions.`,
    };
  }
  if (scope.linkedEnvironments === false && LINKS_ONLY_TOOLS.has(targetName)) {
    return {
      code: "capability_denied",
      message: `Tool "${targetName}" is unavailable while Linked environments is off.`,
    };
  }
  if (scope.forge === false && FORGE_ONLY_TOOLS.has(targetName)) {
    return {
      code: "capability_denied",
      message: `Tool "${targetName}" is unavailable because this project has no configured forge.`,
    };
  }
  if (annotations !== undefined) {
    const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
    if (
      scope.thread.subagent === true &&
      enabledWhen === McpInvocationContext.hiddenFromSubagents
    ) {
      return {
        code: "capability_denied",
        message: `Tool "${targetName}" is not available to delegated subagent sessions.`,
      };
    }
    if (
      scope.linkedEnvironments === false &&
      enabledWhen === McpInvocationContext.hiddenWhileLinksOff
    ) {
      return {
        code: "capability_denied",
        message: `Tool "${targetName}" is unavailable while Linked environments is off.`,
      };
    }
    if (scope.forge === false && enabledWhen === McpInvocationContext.hiddenWithoutForge) {
      return {
        code: "capability_denied",
        message: `Tool "${targetName}" is unavailable because this project has no configured forge.`,
      };
    }
  }
  return undefined;
};

export const formatUnknownToolMessage = (
  targetName: string,
  permittedTools: ReadonlyArray<CompactToolLike>,
): string => {
  const closest = findClosestToolNames(targetName, permittedTools, 3);
  if (closest.length === 0) {
    return `Unknown tool "${targetName}". Call ${COOP_TOOL_HELP_NAME} to inspect available tools.`;
  }
  const byName = new Map(permittedTools.map((tool) => [tool.name, tool]));
  const signatures = closest
    .map((name) => byName.get(name))
    .filter((tool): tool is CompactToolLike => tool !== undefined)
    .map(formatCompactToolSignature);
  return [`Unknown tool "${targetName}". Did you mean:`, ...signatures].join("\n");
};

export const formatValidationErrorWithSignature = (
  message: string,
  tool: CompactToolLike,
): string => `${message}\n\nExpected signature:\n${formatCompactToolSignature(tool)}`;

const PARAMETER_ERROR_TEXT_RE =
  /Unknown argument|Missing key|Expected |Invalid input|ToolParameterValidationError|Invalid params|must be /i;

export const enhanceValidationErrorResult = (
  result: McpSchema.CallToolResult,
  tool: CompactToolLike,
): McpSchema.CallToolResult => {
  if (result.isError !== true) return result;
  const structuredError =
    Predicate.isObject(result.structuredContent) &&
    Predicate.isObject(result.structuredContent.error)
      ? result.structuredContent.error
      : undefined;
  const isAiErrorTag = structuredError?._tag === "AiError";
  const firstTextBlock = result.content.find(
    (block): block is Extract<typeof block, { readonly type: "text" }> => block.type === "text",
  );
  const text = firstTextBlock?.text ?? "";
  if (!isAiErrorTag && !PARAMETER_ERROR_TEXT_RE.test(text)) {
    return result;
  }
  const signature = formatCompactToolSignature(tool);
  if (text.includes(signature)) return result;
  const nextContent =
    firstTextBlock !== undefined
      ? result.content.map((block) =>
          block === firstTextBlock
            ? { ...block, text: formatValidationErrorWithSignature(block.text, tool) }
            : block,
        )
      : [...result.content, { type: "text" as const, text: `Expected signature:\n${signature}` }];
  return new McpSchema.CallToolResult({
    isError: true,
    ...(result._meta === undefined ? {} : { _meta: result._meta }),
    ...(result.structuredContent === undefined
      ? {}
      : { structuredContent: result.structuredContent }),
    content: nextContent,
  });
};
