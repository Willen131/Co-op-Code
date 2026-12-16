// @effect-diagnostics-next-line nodeBuiltinImport:off -- Pure checks need both win32 and posix semantics on every host.
import * as NodePath from "node:path";
import {
  hasReadOnlyThreadTag,
  type OrchestrationV2AppThread,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type RuntimeMode,
} from "@coop-code/contracts";
import * as DateTime from "effect/DateTime";

type Approval = Extract<OrchestrationV2TurnItem, { type: "approval_request" }>;
type ChildRecords = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "nodes" | "runtimeRequests" | "turnItems"
>;

export function activeLocalReview(task: OrchestrationV2Subagent) {
  return (
    task.origin === "app_owned" &&
    task.remoteChild === undefined &&
    typeof task.childThreadId === "string" &&
    task.cancelledRunId === undefined &&
    task.result === null &&
    task.approvalDelegation === "parent" &&
    task.completionDelivery?.state !== "disposed" &&
    ["idle", "pending", "running", "waiting"].includes(task.status)
  );
}

export function approvalContext(
  child: ChildRecords,
  request: OrchestrationV2RuntimeRequest,
  tasks: readonly OrchestrationV2Subagent[],
) {
  const fallback =
    child.thread.forkedFrom?.type === "node" ? child.thread.forkedFrom.nodeId : undefined;
  const runTasks = new Map(
    child.runs.map((run) => [
      run.id,
      run.delegatedTaskId ?? (run.ordinal === 1 ? fallback : undefined),
    ]),
  );
  const nodeTasks = new Map(
    child.nodes.map((node) => [
      node.id,
      node.runId === null ? undefined : runTasks.get(node.runId),
    ]),
  );
  const taskId = nodeTasks.get(request.nodeId);
  const task = tasks.find(
    (t) =>
      t.id === taskId &&
      t.childThreadId === child.thread.id &&
      t.threadId === child.thread.lineage.parentThreadId,
  );
  if (!task) return;
  const items = child.turnItems.filter(
    (i): i is Approval => i.type === "approval_request" && i.requestId === request.id,
  );
  const item = items.length === 1 && items[0]?.nodeId === request.nodeId ? items[0] : undefined;
  const history = child.runtimeRequests
    .filter((r) => r.resolvedBy === "parent_agent" && nodeTasks.get(r.nodeId) === task.id)
    .sort(
      (a, b) =>
        DateTime.toEpochMillis(a.resolvedAt ?? a.createdAt) -
        DateTime.toEpochMillis(b.resolvedAt ?? b.createdAt),
    );
  return { task, item, history, request, child: child.thread };
}

export function evaluateDelegatedApprovalEligibility(input: {
  parent: OrchestrationV2AppThread;
  child: OrchestrationV2AppThread;
  task: OrchestrationV2Subagent;
  request: OrchestrationV2RuntimeRequest;
  item: Approval | undefined;
  history: readonly OrchestrationV2RuntimeRequest[];
  maxRuntimeMode?: RuntimeMode | undefined;
  parentReadOnly?: boolean;
  childReadOnly?: boolean;
}): { eligible: true } | { eligible: false; reason: string } {
  const { parent, child, task, request, item, maxRuntimeMode } = input;
  const deny = (reason: string) => ({ eligible: false, reason }) as const;
  if (
    request.status !== "pending" ||
    request.responseCapability.type !== "live" ||
    (request.kind !== "command" && request.kind !== "file-change")
  )
    return deny("Requires a pending live command or file change");
  if (
    !item ||
    item.requestKind !== request.kind ||
    item.appName !== undefined ||
    item.fullAccessOverride !== undefined
  )
    return deny("Missing or protected approval details");
  if (!activeLocalReview(task)) return deny("Task does not allow local parent review");
  if (
    child.archivedAt !== null ||
    child.deletedAt !== null ||
    input.childReadOnly ||
    hasReadOnlyThreadTag(child.tags)
  )
    return deny("Child inactive or read-only");
  if (
    parent.projectId !== child.projectId ||
    parent.lineage.relationshipToParent === "subagent" ||
    input.parentReadOnly ||
    parent.archivedAt !== null ||
    parent.deletedAt !== null ||
    parent.runtimeMode !== "full-access" ||
    parent.interactionMode !== "default" ||
    hasReadOnlyThreadTag(parent.tags)
  )
    return deny("Parent lacks full access in this project");
  if (maxRuntimeMode !== undefined && maxRuntimeMode !== "full-access")
    return deny("Managed policy limits full access");
  const history = input.history.filter((r) => r.resolvedBy === "parent_agent");
  if (history.length >= 10) return deny("Parent review limit reached");
  if (history.length >= 3 && history.slice(-3).every((r) => r.decision === "decline"))
    return deny("Three consecutive declines");
  return { eligible: true };
}

const sensitive =
  /(?:^|\/)(?:\.git|\.env[^/]*|\.coop-code|appdata|\.codex|\.claude|\.gemini|\.ssh|\.aws)(?:\/|$)/i;

function pathRisk(root: string, raw: string, allowRoot = false) {
  const win = /^[a-z]:[\\/]/i.test(root);
  const api = win ? NodePath.win32 : NodePath.posix;
  const target = raw.replaceAll("\\", "/");
  if (
    !api.isAbsolute(root) ||
    !target ||
    target.startsWith("//") ||
    /[~$%*?"'<>|{}[\]\x00-\x1f]/.test(target) ||
    (win && target.startsWith("/")) ||
    (!win && target.includes(":")) ||
    target.replace(/^[a-z]:\//i, "").includes(":") ||
    target.split("/").some((part) => part !== ".." && part !== "." && /[ .]$/.test(part))
  )
    return "Ambiguous or unbounded path";
  const absolute = api.resolve(root, target);
  const relative = api.relative(api.resolve(root), absolute);
  if (
    (!relative && !allowRoot) ||
    relative === ".." ||
    relative.startsWith(".." + api.sep) ||
    api.isAbsolute(relative)
  )
    return "Project root or outside workspace";
  if (sensitive.test(absolute.replaceAll("\\", "/")) || sensitive.test(target))
    return "Sensitive configuration path";
  return null;
}

function commandRisk(command: string, root: string) {
  const text = command.trim();
  if (
    /\b(?:sudo|runas|icacls|chown|chmod|set-itemproperty|reg(?:\.exe)?\s+(?:add|delete))\b/i.test(
      text,
    )
  )
    return "Elevated or system modification";
  if (/\b(?:curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm)\b/i.test(text))
    return "Potential credential transfer";
  if (/\b(?:pwsh|powershell|eval|iex|invoke-expression|base64)\b/i.test(text))
    return "Encoded or indirect execution";
  if (/\bgit\b.*\b(?:push|reset|clean)\b/i.test(text))
    return "Potentially destructive git operation";
  if (/^(?:rm|remove-item|del|rd|rmdir)\b/i.test(text)) return "Potentially destructive deletion";
  // Only recognize simple commands. Shell expansion, redirection and interpreter flags need a person.
  if (
    /^(?:git (?:status|diff|log|branch|show)(?: (?:--short|--stat|--name-only|--oneline|-s))?|(?:npm|pnpm|vp|yarn) (?:run )?(?:test|lint|typecheck)|pwd|ls|dir)$/.test(
      text,
    )
  )
    return null;
  const match = /^(?:cat|ls|mkdir|touch|git add|git diff|git status) ([a-zA-Z0-9_./:\\-]+)$/.exec(
    text,
  );
  if (match?.[1] && !match[1].startsWith("-")) return pathRisk(root, match[1]);
  return "Unrecognized command or shell syntax";
}

export function scanHighRiskRedlines(input: {
  root: string;
  kind: OrchestrationV2RuntimeRequest["kind"];
  prompt?: string | undefined;
  reason?: string | undefined;
  detail?: string | undefined;
}): string | null {
  const { root, kind, prompt, reason, detail } = input;
  if (!prompt?.trim() || (!NodePath.posix.isAbsolute(root) && !/^[a-z]:[\\/]/i.test(root)))
    return "Missing approval target or workspace";
  for (const field of [prompt, reason, detail]) {
    if (!field) continue;
    if (
      /\b(?:grantRoot|network)\s*=/i.test(field) ||
      /(?:^|[\s"'(,;=])(?!bash\s*:)[a-z_][\w.-]+\s*:/i.test(field)
    )
      return "Protected permissions or tool request";
  }
  for (const extra of [reason, detail]) {
    if (
      extra &&
      (/\bcwd\s*=/i.test(extra) ||
        extra
          .split(/[\s"'=(),;]+/)
          .some(
            (token) =>
              sensitive.test(token.replaceAll("\\", "/")) ||
              (/^(?:[a-z]:|[\\/]|~)/i.test(token) && pathRisk(root, token) !== null),
          ) ||
        /\bgit\b.*\b(?:push|reset|clean)\b/i.test(extra) ||
        /\b(?:git\s+(?:push|reset|clean)|sudo|runas|reg|rm|del|rd|rmdir|remove-item|set-itemproperty|chmod|icacls|chown|curl|wget|iwr|irm|invoke-\w+|pwsh|powershell|iex|eval|base64)\b|\.\.[\\/]|&&|[<>|;$\x60]/i.test(
          extra,
        ))
    )
      return "Suspicious approval details";
  }
  if (kind === "file-change") {
    if (/\bcwd\s*=/i.test(prompt)) return "Unexpected working directory";
    for (const line of prompt.trim().split(/\r?\n/)) {
      const change = /^(?:add|update|delete) (.+)$/i.exec(line);
      for (const target of (change?.[1] ?? line).split(" -> ")) {
        if (/\s|[;&\x60]|\+\d+ more/.test(target)) return "Unrecognized file change";
        const risk = pathRisk(root, target);
        if (risk) return risk;
      }
    }
    return null;
  }
  if (kind !== "command") return "Unsupported approval kind";
  const text = prompt.trim();
  const directory = /\r?\ncwd=((?:[a-z]:[\\/]|\/)[a-zA-Z0-9_.\\/-]*)$/i.exec(text);
  if (directory?.[1] && pathRisk(root, directory[1], true)) return "Untrusted working directory";
  const command = directory ? text.slice(0, directory.index) : text;
  for (const part of command.split(/&&|\|\|?|;|\r?\n|\$\(|\)|\x60/)) {
    const risk = commandRisk(part, root);
    if (risk) return risk;
  }
  return /[$()\x60]/.test(prompt) ? "Shell substitution" : null;
}

export function reviewBlocker(
  context: NonNullable<ReturnType<typeof approvalContext>>,
  parent: OrchestrationV2AppThread,
  root: string,
  maxRuntimeMode: RuntimeMode | undefined,
  access?: { parentReadOnly: boolean; childReadOnly: boolean },
) {
  const check = evaluateDelegatedApprovalEligibility({
    ...context,
    parent,
    maxRuntimeMode,
    ...access,
  });
  if (!check.eligible) return check.reason;
  const item = context.item;
  const detail =
    item && "detail" in item && typeof item.detail === "string" ? item.detail : undefined;
  return scanHighRiskRedlines({
    root,
    kind: context.request.kind,
    prompt: item?.prompt,
    reason: item?.reason,
    detail,
  });
}
