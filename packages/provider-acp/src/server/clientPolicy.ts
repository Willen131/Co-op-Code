// @effect-diagnostics nodeBuiltinImport:off
import type { ProviderInteractionMode, RuntimeMode } from "@coop-code/contracts";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface AcpRuntimePolicy {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly cwd: string | null;
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
  readonly workspace?: { readonly extraRoots: ReadonlyArray<string> } | undefined;
}

export type AcpPermissionDisposition = "allow" | "ask" | "deny";

export function unknownRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// The path is joined and resolved exactly as written; only the operating system may read it differently.
function resolveAcpPermissionPath(path: string, cwd: string | null): string | undefined {
  if (path.trim().length === 0) return undefined;
  if (NodePath.isAbsolute(path)) return path;
  if (cwd === null || cwd.trim().length === 0) return undefined;
  return `${cwd}${cwd.endsWith(NodePath.sep) ? "" : NodePath.sep}${path}`;
}

function acpPathIsWithinRoot(path: string, root: string): boolean {
  const relative = NodePath.relative(root, path);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
}

// Canonicalize existing ancestors for symlink-aware checks of new paths; fail closed on errors.
function canonicalizeExistingAncestor(path: string): string | undefined {
  let candidate = path;
  const missingSuffix: Array<string> = [];

  while (true) {
    try {
      return NodePath.resolve(NodeFS.realpathSync.native(candidate), ...missingSuffix);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        return undefined;
      }
    }

    try {
      NodeFS.lstatSync(candidate);
      return undefined;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        return undefined;
      }
    }

    const parent = NodePath.dirname(candidate);
    if (parent === candidate) return undefined;
    missingSuffix.unshift(NodePath.basename(candidate));
    candidate = parent;
  }
}

function acpCanonicalPathForContainment(path: string): string | undefined {
  const canonical = canonicalizeExistingAncestor(path);
  if (
    canonical === undefined ||
    NodePath.sep !== "\\" ||
    !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path)
  ) {
    return canonical;
  }
  // Windows may collapse parent segments before resolving links. Require both interpretations to agree.
  const root = NodePath.parse(path).root;
  let current = root;
  for (const component of path.slice(root.length).split(/[\\/]+/)) {
    if (component === "..") {
      const directory = canonicalizeExistingAncestor(current);
      if (directory === undefined) return undefined;
      current = NodePath.dirname(directory);
    } else {
      current = NodePath.join(current, component);
    }
  }
  const physical = canonicalizeExistingAncestor(current);
  return physical !== undefined && NodePath.relative(canonical, physical) === ""
    ? physical
    : undefined;
}

/**
 * Every path a file change touches, each exactly as the agent sent it, or "unknown" when any
 * part of the change could not be read. An unknown change is never approved by a folder check.
 */
export type AcpChangedPaths = ReadonlyArray<string> | "unknown";

/** A change that names more paths than this is treated as unknown rather than resolved one by one. */
const MAX_ACP_CHANGED_PATHS = 256;

function acpCheckablePath(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    return undefined;
  }
  if (NodePath.isAbsolute(value)) return value;
  if (value.startsWith("~") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return undefined;
  if (NodePath.sep === "/" && value.includes("\\")) return undefined;
  return value;
}

/** Both sets together; unknown stays unknown. */
export function mergeAcpChangedPaths(
  left: AcpChangedPaths | undefined,
  right: AcpChangedPaths | undefined,
): AcpChangedPaths {
  if (left === "unknown" || right === "unknown") return "unknown";
  if (left === undefined || left.length === 0) return right ?? [];
  if (right === undefined || right.length === 0) return left;
  const merged = [...new Set([...left, ...right])];
  return merged.length > MAX_ACP_CHANGED_PATHS ? "unknown" : merged;
}

/** The keys of a tool call's raw input that name a file it changes. */
const ACP_RAW_INPUT_PATH_KEYS = ["path", "filePath", "file_path"] as const;

export function acpChangedPathsOfToolCall(toolCall: {
  readonly locations?: unknown;
  readonly content?: unknown;
  readonly rawInput?: unknown;
}): AcpChangedPaths {
  const paths = new Set<string>();
  let complete = true;
  const requirePath = (value: unknown) => {
    const path = acpCheckablePath(value);
    if (path === undefined) complete = false;
    else paths.add(path);
  };
  const { locations, content, rawInput } = toolCall;
  if (Array.isArray(locations)) {
    for (const location of locations) requirePath(unknownRecord(location)?.path);
  } else if (locations !== undefined && locations !== null) {
    complete = false;
  }
  if (Array.isArray(content)) {
    for (const value of content) {
      const entry = unknownRecord(value);
      if (entry?.type === "content" || entry?.type === "terminal") continue;
      if (entry?.type !== "diff") {
        complete = false;
        continue;
      }
      if (entry.changes === undefined || entry.changes === null) {
        requirePath(entry.path);
        continue;
      }
      if (!Array.isArray(entry.changes)) {
        complete = false;
        continue;
      }
      if (entry.path !== undefined && entry.path !== null) requirePath(entry.path);
      for (const changeValue of entry.changes) {
        const change = unknownRecord(changeValue);
        switch (change?.operation) {
          case "move":
            requirePath(change.oldPath);
            requirePath(change.path);
            break;
          case "add":
          case "delete":
          case "modify":
          case "copy":
            requirePath(change.path);
            break;
          default:
            complete = false;
        }
      }
    }
  } else if (content !== undefined && content !== null) {
    complete = false;
  }
  const input = unknownRecord(rawInput);
  if (input !== undefined) {
    for (const key of ACP_RAW_INPUT_PATH_KEYS) {
      const value = input[key];
      if (value !== undefined && value !== null) requirePath(value);
    }
  }
  return complete && paths.size <= MAX_ACP_CHANGED_PATHS ? [...paths] : "unknown";
}

interface AcpPolicyOperation {
  readonly kind: string | null | undefined;
  readonly changedPaths: AcpChangedPaths;
  readonly requiresReview?: boolean;
}

function acpPolicyRequiresApproval(runtimePolicy: AcpRuntimePolicy): boolean {
  return runtimePolicy.approvalPolicy === undefined
    ? runtimePolicy.runtimeMode === "approval-required"
    : runtimePolicy.approvalPolicy !== "never";
}

function isAcpReadKind(toolKind: string): boolean {
  return toolKind === "read" || toolKind === "search" || toolKind === "think";
}

/** Reads never ask; an absent sandbox implies read-only in approval-required mode. */
function acpReadDisposition(runtimePolicy: AcpRuntimePolicy): "allow" | "deny" {
  switch (unknownRecord(runtimePolicy.sandboxPolicy)?.type) {
    case undefined:
    case "readOnly":
    case "workspaceWrite":
    case "dangerFullAccess":
    case "externalSandbox":
      return "allow";
    default:
      return "deny";
  }
}

/** True when the change names at least one path and every path is inside `cwd`, a sandbox writable root or one of the thread's other folders. */
export function acpMutationStaysInWorkspace(
  runtimePolicy: AcpRuntimePolicy,
  sandboxPolicy: Record<string, unknown>,
  changedPaths: AcpChangedPaths,
): boolean {
  if (changedPaths === "unknown" || changedPaths.length === 0) return false;
  const cwd =
    typeof runtimePolicy.cwd === "string" && runtimePolicy.cwd.trim().length > 0
      ? (resolveAcpPermissionPath(runtimePolicy.cwd, process.cwd()) ?? null)
      : null;
  const roots: Array<string> = [];
  if (cwd !== null) {
    const canonicalCwd = acpCanonicalPathForContainment(cwd);
    if (canonicalCwd !== undefined) roots.push(canonicalCwd);
  }
  const writableRoots = [
    ...(Array.isArray(sandboxPolicy.writableRoots) ? sandboxPolicy.writableRoots : []),
    ...(runtimePolicy.workspace?.extraRoots ?? []),
  ];
  for (const writableRoot of writableRoots) {
    if (typeof writableRoot !== "string") continue;
    const resolved = resolveAcpPermissionPath(writableRoot, cwd);
    if (resolved === undefined) continue;
    const canonicalRoot = acpCanonicalPathForContainment(resolved);
    if (canonicalRoot !== undefined) roots.push(canonicalRoot);
  }
  if (roots.length === 0) return false;

  for (const changedPath of changedPaths) {
    const resolved = resolveAcpPermissionPath(changedPath, cwd);
    const canonicalPath =
      resolved === undefined ? undefined : acpCanonicalPathForContainment(resolved);
    if (
      canonicalPath === undefined ||
      !roots.some((root) => acpPathIsWithinRoot(canonicalPath, root))
    ) {
      return false;
    }
  }
  return true;
}

function acpOperationDisposition(
  runtimePolicy: AcpRuntimePolicy,
  operation: AcpPolicyOperation,
): AcpPermissionDisposition {
  const toolKind = operation.kind ?? "other";
  const sandboxPolicy = unknownRecord(runtimePolicy.sandboxPolicy);
  if (sandboxPolicy?.type === "readOnly" && !isAcpReadKind(toolKind)) return "deny";
  if (operation.requiresReview) return "ask";
  if (isAcpReadKind(toolKind)) {
    return acpReadDisposition(runtimePolicy);
  }
  if (acpPolicyRequiresApproval(runtimePolicy)) {
    return "ask";
  }
  if (runtimePolicy.interactionMode === "plan") return "ask";

  switch (sandboxPolicy?.type) {
    case "workspaceWrite":
      if (isAcpMutationKind(toolKind)) {
        return acpMutationStaysInWorkspace(
          runtimePolicy,
          sandboxPolicy ?? {},
          operation.changedPaths,
        )
          ? "allow"
          : "deny";
      }
      return "deny";
    case "dangerFullAccess":
    case "externalSandbox":
    case undefined:
      if (sandboxPolicy?.type === undefined && runtimePolicy.runtimeMode === "approval-required")
        return "deny";
      if (runtimePolicy.runtimeMode === "auto-accept-edits") {
        // Auto-accept covers file changes in the thread's own folders; the user decides the rest.
        return isAcpMutationKind(toolKind) &&
          acpMutationStaysInWorkspace(runtimePolicy, {}, operation.changedPaths)
          ? "allow"
          : "ask";
      }
      return "allow";
    default:
      return "deny";
  }
}

function isAcpMutationKind(toolKind: string): boolean {
  return toolKind === "edit" || toolKind === "delete" || toolKind === "move";
}

export function acpFullAccessOverride(request: EffectAcpSchema.RequestPermissionRequest) {
  const override =
    unknownRecord(request)?.fullAccessOverride ?? unknownRecord(request._meta)?.fullAccessOverride;
  return override === "ask_rule" || override === "provider_check" ? override : undefined;
}

export function acpPermissionDisposition(
  runtimePolicy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  return acpOperationDisposition(runtimePolicy, {
    requiresReview: acpFullAccessOverride(request) !== undefined,
    kind: request.subject?.type === "command" ? "execute" : request.toolCall.kind,
    changedPaths: acpChangedPathsOfToolCall(request.toolCall),
  });
}

export function acpClientExecuteDisposition(
  runtimePolicy: AcpRuntimePolicy,
): AcpPermissionDisposition {
  return acpOperationDisposition(runtimePolicy, { kind: "execute", changedPaths: [] });
}

export interface AcpApprovalGrantInput {
  /** The approved request's ACP tool kind, after ID-only requests take their tracked call's kind. */
  readonly toolKind: string;
  readonly scope: "session" | "turn";
  readonly turnKey: string;
}

export interface AcpClientPolicyGrants {
  readonly clear: () => void;
  readonly recordApproval: (input: AcpApprovalGrantInput) => void;
  readonly consumeExecute: (turnKey: string | null) => boolean;
}

/** ACP cannot link a terminal to a command, so count single approvals within their turn. */
export function makeAcpClientPolicyGrants(): AcpClientPolicyGrants {
  let sessionExecute = false;
  let creditTurn: string | null = null;
  let singleExecuteCredits = 0;
  return {
    clear: () => {
      sessionExecute = false;
      creditTurn = null;
      singleExecuteCredits = 0;
    },
    recordApproval: (input) => {
      // Other kinds also show as command cards, but approving them must not open terminals.
      if (input.toolKind !== "execute") return;
      if (input.scope === "session") {
        sessionExecute = true;
      } else {
        if (creditTurn !== input.turnKey) singleExecuteCredits = 0;
        creditTurn = input.turnKey;
        singleExecuteCredits += 1;
      }
    },
    consumeExecute: (turnKey) => {
      if (sessionExecute) return true;
      if (creditTurn !== turnKey || singleExecuteCredits === 0) return false;
      singleExecuteCredits -= 1;
      return true;
    },
  };
}
