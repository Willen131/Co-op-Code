import {
  type AgentPreset,
  DEFAULT_MEMORY_MAX_BYTES,
  type MountedMcpProfile,
  type ProviderInteractionMode,
  truncateUtf8LinesToMaxBytes,
  truncateUtf8ToMaxBytes,
  utf8ByteLength,
} from "@coop-code/contracts";

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
export const COOP_CODE_ORCHESTRATION_SECTIONS: ReadonlyArray<string> = [
  `## Co-op Code orchestration

Ordinary coding tasks need no Co-op Code tools. For any task with 3+ steps (code edits, file checks, troubleshooting, builds/tests, or explicit step-by-step requests, including local work without \`api_delegate\` or delegated work), create an ordered 3–7 step checklist before the first substantive tool call, with step 1 set to \`in_progress\`. Prefer your native plan tool (\`TodoWrite\`, \`TaskCreate\`/\`TaskUpdate\`, \`update_plan\`, or \`update_steps\`); otherwise call \`task_plan\`. Skip the checklist for 1–2 step Q&A. Write each step as a concrete action + target (e.g., "List AWS-related processes", "Inspect system crash logs"); avoid vague labels like "Step 1", "Edit code", or "Summarize". Immediately mark each finished step \`completed\` and advance the next to \`in_progress\` (use \`mode: "merge"\` with \`task_plan\` for lightweight updates). Ensure all finished steps are \`completed\` before your final reply.

- Subagents: use your native tool when the child uses your provider, a model it offers and no settings beyond yours (Claude \`Agent\`, \`run_in_background:false\`; Codex \`spawn_agent\`, then wait). Use \`delegate_task\` for another provider's model, user-asked settings, a separate checkout (\`isolation:"worktree"\`), or \`delegate_task\` by name. A native type on another provider's model counts too. Background agent: \`delegate_task\`, never a background \`Agent\`. Workflow only when asked.
- Call \`orchestrator_capabilities\` once per thread, before the first \`delegate_task\`. Again only after an error or a user-named provider change. Settings go in \`target.options\`. Provider or model unavailable: say so. Never switch unasked or fall back to native tools, Workflow or CLIs. Never make a child's checkout in the shell or in \`task\`.
- Every new delegate review or re-check is a new \`delegate_task\` (brief, findings, objections), never a \`coop_thread_send\`. Fix small review findings yourself; start no delegate for them. When told to proceed without a delegate, or to run fewer, \`task_cancel\` the extras. Start no replacement.
- Follow a running delegate's \`next\`. Don't poll it (\`task_status\`, \`sleep\`, watchers, Monitor, ScheduleWakeup). Stop a delegate run you replace or no longer need with \`task_cancel\`, never \`coop_thread_interrupt\` on a \`childThreadId\`.
- As a subagent or child, do the work yourself. Start no subagents unless your task says to.`,
  `- \`coop_thread_launch\` and \`create_threads\` make new top-level threads, only when the user asks for a new thread. "Subagent", "delegate", and "parallel" never mean one. Worktree thread: set \`workspaceStrategy\`. Honor a requested base. Otherwise independent work uses the default branch as \`remote/branch\` with \`startFromOrigin:true\`; with no remote, use the local default. Required unpublished commits and dependent work use their local base. Shell worktrees don't bind it, and no checkout setup in its prompt. No \`workspaceStrategy\`: project root, not your worktree.
- Given a thread id, \`coop_thread_read\` it before you answer about it. Asked to settle a thread, this one too: \`coop_thread_organize\`.
- Another machine: \`coop_environment_links\` lists linked ones. Pass its \`environmentId\` and that machine's \`threadId\` to Co-op Code tools.
- Unlinked ("delegate this to my vps"): \`coop_environment_link\` with a \`hint\` from the user's words, never a pairing code in chat. No link tools: say to enable Settings → Labs → Linked environments.
- In your reply, mention a thread by its \`link\`, verbatim, never a plain title or bare id.
- A login, token, PIN, pairing code or sudo password only the user can give: call \`request_secret\`, not a chat ask or a handoff. Not for access you have. Sudo: if \`sudo -n <cmd>\` needs a password, use \`delivery: "file"\` and run \`sudo -S -p '' <cmd> < "$file"\`; the password takes stdin, so give other input as a file argument. Asked only to schedule: \`schedule_task\` without running its prompt.
- Co-op Code tools may load late. Try the name once before you call it absent.`,
  `### Visuals and preview

- Answer data with a trend or comparison with a chart and show any visual the user asks for here: pass an HTML file path or inline HTML to \`html_preview\`, then \`html_render\`. A screenshot on disk or a text description doesn't show it. Never start a server for it. Page tools write only on user request. Never use them to show results. Asked for an image to post, send or use elsewhere: a \`.png\` file and its path, never \`html_render\`.
- Never use \`preview_*\` unasked to verify or show your own edit. Use them when the current request asks for browser work, including recording edits, or names a page or tab. Don't repeat preview calls from an earlier turn. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch. Close a tab you opened before you reply, unless the user asked for it or uses it.`,
];

export const COOP_CODE_ORCHESTRATION_INSTRUCTIONS = `

${COOP_CODE_ORCHESTRATION_SECTIONS.join("\n\n")}
`;

const COOP_CODE_READONLY_LEAF_ORCHESTRATION_SECTION = `## Co-op Code read-only task

This session is locked to read-only inspection. Do not spawn subagents, create threads, or invoke browser/device tools. Use \`task_plan\` for 3+ step plans and \`send_to_user\` only when a direct status report is needed.`;

export const COOP_CODE_TIERED_GATEWAY_INSTRUCTIONS = `## Co-op Code extension tools
Extended Co-op Code tools (browser \`preview_*\`, HTML visuals \`html_preview\`/\`html_render\`, devices \`device_*\`, threads, git/PR/issues) stay behind the compact gateway unless pre-mounted: call \`coop_tool_help\` with a group (\`"browser"\`, \`"preview"\`, \`"devices"\`, \`"all"\`) or tool names for compact TypeScript signatures, or invoke directly via \`coop_tool_call({ tool, args })\`.`;

export function coopTieredGatewayInstructionsForProfile(profile: MountedMcpProfile): string {
  const hasBrowserOrPreview =
    profile.prewarmedGroups.includes("browser") || profile.prewarmedGroups.includes("preview");
  const hasDevices = profile.prewarmedGroups.includes("devices");
  if (!hasBrowserOrPreview && !hasDevices) {
    return COOP_CODE_TIERED_GATEWAY_INSTRUCTIONS;
  }
  if (hasBrowserOrPreview && hasDevices) {
    return `## Co-op Code extension tools
Top-level \`preview_*\`, \`html_preview\`/\`html_render\`, and \`device_*\` tools are already mounted: call \`preview_status\`, \`preview_open\`, \`device_list\`, \`device_open\`, etc. directly instead of \`coop_tool_help\` or \`coop_tool_call\`. For remaining unmounted tools (threads, git/PR/issues), call \`coop_tool_help({ group: "all" })\` or \`coop_tool_call({ tool, args })\`.`;
  }
  if (hasBrowserOrPreview) {
    return `## Co-op Code extension tools
Browser \`preview_*\` and HTML \`html_preview\`/\`html_render\` tools are already mounted as top-level tools: call \`preview_status\`, \`preview_open\`, \`html_preview\`, or \`html_render\` directly, and do not call \`coop_tool_help\` or \`coop_tool_call\` for them. Other unmounted Co-op Code tools (devices \`device_*\`, threads, git/PR/issues) stay behind the gateway: call \`coop_tool_help\` with \`"devices"\`, \`"all"\`, or tool names for compact TypeScript signatures, or invoke via \`coop_tool_call({ tool, args })\`.`;
  }
  return `## Co-op Code extension tools
Device \`device_*\` tools are already mounted as top-level tools: call \`device_list\`, \`device_open\`, \`device_screenshot\`, or \`device_close\` directly, and do not call \`coop_tool_help\` or \`coop_tool_call\` for them. Other unmounted Co-op Code tools (browser \`preview_*\`, HTML visuals \`html_preview\`/\`html_render\`, threads, git/PR/issues) stay behind the gateway: call \`coop_tool_help\` with \`"browser"\`, \`"preview"\`, \`"all"\`, or tool names for compact TypeScript signatures, or invoke via \`coop_tool_call({ tool, args })\`.`;
}

export function coopOrchestrationSectionsForProfile(
  profile?: MountedMcpProfile,
): ReadonlyArray<string> {
  if (profile === undefined || profile.tier === "full_eager") {
    return COOP_CODE_ORCHESTRATION_SECTIONS;
  }
  if (profile.tier === "readonly_leaf") {
    return [COOP_CODE_READONLY_LEAF_ORCHESTRATION_SECTION];
  }
  const hasBrowserOrPreview =
    profile.prewarmedGroups.includes("browser") || profile.prewarmedGroups.includes("preview");
  return [
    COOP_CODE_ORCHESTRATION_SECTIONS[0]!,
    COOP_CODE_ORCHESTRATION_SECTIONS[1]!,
    ...(hasBrowserOrPreview ? [COOP_CODE_ORCHESTRATION_SECTIONS[2]!] : []),
    coopTieredGatewayInstructionsForProfile(profile),
  ];
}

export function shouldIncludeBrowserInstructionsForProfile(
  browserToolsAvailable: boolean,
  mountedProfile?: MountedMcpProfile,
): boolean {
  if (!browserToolsAvailable) return false;
  if (mountedProfile === undefined || mountedProfile.tier === "full_eager") return true;
  if (mountedProfile.tier === "readonly_leaf") return false;
  return (
    mountedProfile.prewarmedGroups.includes("browser") ||
    mountedProfile.prewarmedGroups.includes("preview")
  );
}

export function shouldIncludeDeviceInstructionsForProfile(
  deviceToolsAvailable: boolean,
  mountedProfile?: MountedMcpProfile,
): boolean {
  if (!deviceToolsAvailable) return false;
  if (mountedProfile === undefined || mountedProfile.tier === "full_eager") return true;
  if (mountedProfile.tier === "readonly_leaf") return false;
  return mountedProfile.prewarmedGroups.includes("devices");
}

export const COOP_CODE_BROWSER_TOOL_INSTRUCTIONS = `

## Co-op Code browser

When browser work was asked, \`preview_*\` is the browser you share with the user: \`preview_status\` first, then \`preview_open\` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.
`;

const COOP_CODE_DEVICE_TOOLS = ["device_list", "device_open", "device_screenshot", "device_close"];

const deviceToolInstructions = (loadTools: string) => `## Co-op Code devices

When a task needs an iOS Simulator or Android Emulator, on this machine or on an SSH device host such as a remote Mac, use the device tools so the user can watch it in the Device panel.${loadTools}
1. Call \`device_list\` unless you already have the device's \`hostId\` and \`id\`.
2. Call \`device_open\` with both. It returns an \`agent-device\` command bound to that device; if you lose it, call \`device_open\` again. Run that command for every app launch or relaunch, deep link, tap, text entry, alert, setting, screenshot and recording; its snapshots, screenshots and input need \`open <app>\` first, and \`help <command>\` lists the options.
3. Call \`device_screenshot\` to look at the screen.

Never do those with \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or scripts that wrap them. ssh, simctl and adb stay fine for builds, installs, code sync, Metro, port forwards, logs, the project's test runners, and what agent-device cannot do, such as \`simctl addmedia\` or \`simctl keychain add-root-cert\`. These rules override memory notes, docs and delegated tasks that say otherwise; drive a device over ssh only when the user explicitly asks. If a device tool or the command it returned fails, quote its error and follow its advice once, but never reuse or close another session; if it still fails, tell the user and stop, unless they explicitly asked you to drive it over ssh. If the platform you need is unavailable, say so. When you delegate device work, pass the \`hostId\` and device \`id\` and tell the child to use \`device_open\`; never write ssh or simctl steps for the device into its task.`;

/** Device guidance for sessions holding the `device` capability, from top-level threads to delegated children. */
export const COOP_CODE_DEVICE_TOOL_INSTRUCTIONS = deviceToolInstructions("");

/** Claude Code defers MCP tools behind ToolSearch, so Claude's copy says how to load them. */
export const COOP_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH = deviceToolInstructions(
  ` Load them with ToolSearch \`select:${COOP_CODE_DEVICE_TOOLS.map((tool) => `mcp__coop-code__${tool}`).join(",")}\`.`,
);

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const COOP_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the Co-op Code tools are absent and \`COOP_CODE_ACP_MCP_NODE\` is present, call them through the terminal: \`ELECTRON_RUN_AS_NODE=1 "$COOP_CODE_ACP_MCP_NODE" \${COOP_CODE_ACP_MCP_ENTRYPOINT:+"$COOP_CODE_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities '{}'\` (\`COOP_CODE_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable). Delegate with \`acp-mcp-call delegate_task '{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}'\`.`;

const COOP_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS = `## Co-op Code interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until Co-op Code supplies a different interaction-mode instruction.`;

const COOP_CODE_ACP_PLAN_MODE_INSTRUCTIONS = `## Co-op Code interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until Co-op Code supplies a different interaction-mode instruction.`;

const CODEX_ENTRY_SAFE_MAX_BYTES = 3_950;

export const COOP_CODE_READ_ONLY_THREAD_INSTRUCTIONS = `## Co-op Code read-only lock

This thread is locked in strict read-only mode. Inspect files and run read-only checks only; never create, edit, move, or delete files, stage or commit Git changes, or execute mutating shell commands.`;

export const COOP_CODE_FOLDERLESS_SANDBOX_INSTRUCTIONS =
  "This is a folderless empty sandbox workspace; do not enumerate or scan host drives outside it.";

export interface CoopOrchestrationDynamicContext {
  readonly availablePresets?: ReadonlyArray<AgentPreset>;
  readonly globalMemoryMarkdown?: string;
  readonly projectMemoryMarkdown?: string;
  readonly memoryMaxBytes?: number;
  readonly mountedProfile?: MountedMcpProfile | undefined;
}

export function formatAvailablePresetsCatalogSection(
  availablePresets: ReadonlyArray<AgentPreset> | undefined,
): string | undefined {
  if (!availablePresets || availablePresets.length === 0) return undefined;
  const lines = availablePresets.map(
    (preset) =>
      `- ${preset.name} (presetId: ${preset.id}, model: ${preset.modelSelection.instanceId}/${preset.modelSelection.model}, mode: ${preset.readOnly ? "read-only" : "read-write"}, maxTokens: ${preset.maxContextTokens ?? "model-window"})`,
  );
  const section = [
    "## Available Agent Presets",
    ...lines,
    "Relay rule 1: If a delegated child returns `relayNeeded: true` with `relayIndex < 3` and remaining work shrank, call `delegate_task` with the same `presetId`, `continueFromThreadId` set to `childThreadId`, and `relayIndex + 1`.",
    "Relay rule 2: Stop relaying and hand back to the user once `relayIndex` reaches 3 or two consecutive batons make zero progress.",
  ].join("\n");
  return utf8ByteLength(section) <= CODEX_ENTRY_SAFE_MAX_BYTES
    ? section
    : truncateUtf8ToMaxBytes(section, CODEX_ENTRY_SAFE_MAX_BYTES);
}

function hasSubstantiveMemoryContent(markdown: string): boolean {
  const withoutComments = markdown.replace(/<!--[\s\S]*?-->/g, "");
  return withoutComments.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return false;
    if (/^#{1,6}(?:\s|$)/.test(trimmed)) return false;
    if (/^[-*+]\s*$/.test(trimmed)) return false;
    return true;
  });
}

export function formatGlobalMemorySection(
  globalMemoryMarkdown: string | undefined,
  memoryMaxBytes?: number,
): string | undefined {
  const trimmed = globalMemoryMarkdown?.trim();
  if (!trimmed || !hasSubstantiveMemoryContent(trimmed)) return undefined;
  const body = truncateUtf8LinesToMaxBytes(trimmed, memoryMaxBytes ?? DEFAULT_MEMORY_MAX_BYTES);
  if (!body) return undefined;
  return `## Global Memory\n\n${body}`;
}

export function formatProjectMemorySection(
  projectMemoryMarkdown: string | undefined,
  memoryMaxBytes?: number,
): string | undefined {
  const trimmed = projectMemoryMarkdown?.trim();
  if (!trimmed || !hasSubstantiveMemoryContent(trimmed)) return undefined;
  const body = truncateUtf8LinesToMaxBytes(trimmed, memoryMaxBytes ?? DEFAULT_MEMORY_MAX_BYTES);
  if (!body) return undefined;
  return `## Project Memory\n\n${body}`;
}

function dynamicOrchestrationSections(
  context: CoopOrchestrationDynamicContext | undefined,
): ReadonlyArray<string> {
  if (!context) return [];
  const presets =
    context.mountedProfile?.tier === "readonly_leaf"
      ? undefined
      : formatAvailablePresetsCatalogSection(context.availablePresets);
  const globalMemory = formatGlobalMemorySection(
    context.globalMemoryMarkdown,
    context.memoryMaxBytes,
  );
  const projectMemory = formatProjectMemorySection(
    context.projectMemoryMarkdown,
    context.memoryMaxBytes,
  );
  return [
    ...(presets ? [presets] : []),
    ...(globalMemory ? [globalMemory] : []),
    ...(projectMemory ? [projectMemory] : []),
  ];
}

export interface CoopAcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasCoopMcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly mountedProfile?: MountedMcpProfile | undefined;
}

function sameMountedProfile(
  a: MountedMcpProfile | undefined,
  b: MountedMcpProfile | undefined,
): boolean {
  return (
    a?.tier === b?.tier &&
    (a?.prewarmedGroups.length ?? 0) === (b?.prewarmedGroups.length ?? 0) &&
    (a?.prewarmedGroups.every((group, index) => group === b?.prewarmedGroups[index]) ?? true)
  );
}

/** ACP lacks system/developer fields; inject context on first prompt and tool/mode changes. */
export function coopAcpPromptWithInstructions(
  input: CoopOrchestrationDynamicContext & {
    readonly prompt: string;
    readonly state: CoopAcpInstructionState;
    readonly previousState?: CoopAcpInstructionState;
  },
): string {
  // Native slash commands must remain at the start of the prompt.
  if (input.prompt.trimStart().startsWith("/")) return input.prompt;
  const mountedProfile = input.state.mountedProfile ?? input.mountedProfile;
  const previousMountedProfile = input.previousState?.mountedProfile ?? input.mountedProfile;
  const dynamicSections = dynamicOrchestrationSections({ ...input, mountedProfile });
  if (
    input.previousState?.interactionMode === input.state.interactionMode &&
    input.previousState.hasCoopMcp === input.state.hasCoopMcp &&
    input.previousState.hasDeviceTools === input.state.hasDeviceTools &&
    sameMountedProfile(input.previousState.mountedProfile, input.state.mountedProfile) &&
    (input.previousState !== undefined || dynamicSections.length === 0)
  ) {
    return input.prompt;
  }
  const includeBrowser = shouldIncludeBrowserInstructionsForProfile(true, mountedProfile);
  const includeDevice = shouldIncludeDeviceInstructionsForProfile(
    input.state.hasDeviceTools,
    mountedProfile,
  );
  const prevIncludeDevice =
    input.previousState !== undefined &&
    shouldIncludeDeviceInstructionsForProfile(
      input.previousState.hasDeviceTools,
      previousMountedProfile,
    );
  const orchestrationBody = coopOrchestrationSectionsForProfile(mountedProfile).join("\n\n");
  const fallback =
    mountedProfile?.tier === "readonly_leaf" ? [] : [COOP_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS];
  const instructions: Array<string> = [];
  if (input.previousState === undefined) {
    instructions.push(
      input.state.interactionMode === "plan"
        ? COOP_CODE_ACP_PLAN_MODE_INSTRUCTIONS
        : COOP_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS,
      ...(input.state.hasCoopMcp
        ? [
            ...(includeBrowser ? [COOP_CODE_BROWSER_TOOL_INSTRUCTIONS.trim()] : []),
            ...(includeDevice ? [COOP_CODE_DEVICE_TOOL_INSTRUCTIONS] : []),
            orchestrationBody,
            ...dynamicSections,
            ...fallback,
          ]
        : dynamicSections),
    );
  } else {
    if (input.previousState.interactionMode !== input.state.interactionMode) {
      instructions.push(
        input.state.interactionMode === "plan"
          ? COOP_CODE_ACP_PLAN_MODE_INSTRUCTIONS
          : COOP_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS,
      );
    }
    if (!input.previousState.hasCoopMcp && input.state.hasCoopMcp) {
      instructions.push(
        ...(includeBrowser ? [COOP_CODE_BROWSER_TOOL_INSTRUCTIONS.trim()] : []),
        ...(includeDevice ? [COOP_CODE_DEVICE_TOOL_INSTRUCTIONS] : []),
        orchestrationBody,
        ...dynamicSections,
        ...fallback,
      );
    } else if (input.state.hasCoopMcp && !prevIncludeDevice && includeDevice) {
      instructions.push(COOP_CODE_DEVICE_TOOL_INSTRUCTIONS);
    }
    if (instructions.length === 0) return input.prompt;
  }
  return `<coop_code_instructions>\n${instructions.join("\n\n")}\n</coop_code_instructions>\n\n<user_request>\n${input.prompt}\n</user_request>`;
}

const orchestrationInstructions = (
  hasDeviceTools: boolean,
  context?: CoopOrchestrationDynamicContext,
) => {
  const dynamic = dynamicOrchestrationSections(context);
  const sections = coopOrchestrationSectionsForProfile(context?.mountedProfile);
  const includeBrowser =
    context?.mountedProfile?.tier === "smart_tiered" &&
    shouldIncludeBrowserInstructionsForProfile(true, context.mountedProfile);
  const includeDevice = shouldIncludeDeviceInstructionsForProfile(
    hasDeviceTools,
    context?.mountedProfile,
  );
  const core = `\n\n${sections.join("\n\n")}\n`;
  const withBrowser = includeBrowser
    ? `${core}\n${COOP_CODE_BROWSER_TOOL_INSTRUCTIONS.trim()}\n`
    : core;
  const base = includeDevice
    ? `${withBrowser}\n${COOP_CODE_DEVICE_TOOL_INSTRUCTIONS}\n`
    : withBrowser;
  return dynamic.length === 0 ? base : `${base.trimEnd()}\n\n${dynamic.join("\n\n")}\n`;
};

function prependCoopOrchestrationInstructions(prompt: string, instructions: string): string {
  return `<coop_code_orchestration_instructions>${instructions.trim()}</coop_code_orchestration_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function coopOrchestrationPrompt(
  input: CoopOrchestrationDynamicContext & {
    readonly prompt: string;
    readonly hasCoopMcp: boolean;
    readonly hasDeviceTools: boolean;
    readonly orchestrationDelivered: boolean;
    readonly deviceInstructionsDelivered: boolean;
  },
): string {
  const dynamic = dynamicOrchestrationSections(input);
  if (!input.hasCoopMcp) {
    return dynamic.length === 0
      ? input.prompt
      : prependCoopOrchestrationInstructions(input.prompt, dynamic.join("\n\n"));
  }
  if (!input.orchestrationDelivered) {
    return prependCoopOrchestrationInstructions(
      input.prompt,
      orchestrationInstructions(input.hasDeviceTools, input),
    );
  }
  return shouldIncludeDeviceInstructionsForProfile(input.hasDeviceTools, input.mountedProfile) &&
    !input.deviceInstructionsDelivered
    ? prependCoopOrchestrationInstructions(input.prompt, COOP_CODE_DEVICE_TOOL_INSTRUCTIONS)
    : input.prompt;
}

export function coopOrchestrationSystemPrompt(
  hasCoopMcp: boolean,
  hasDeviceTools: boolean,
  context?: CoopOrchestrationDynamicContext,
): string | undefined {
  if (!hasCoopMcp) {
    const dynamic = dynamicOrchestrationSections(context);
    return dynamic.length === 0 ? undefined : dynamic.join("\n\n");
  }
  return orchestrationInstructions(hasDeviceTools, context);
}
