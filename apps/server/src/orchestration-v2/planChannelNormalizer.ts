import type {
  OrchestrationV2PlanArtifact,
  OrchestrationV2PlanStep,
  OrchestrationV2Run,
  PlanId,
  RunId,
} from "@coop-code/contracts";
import {
  COOP_TOOL_CALL_NAME,
  stripCoopToolPrefix,
  unwrapCoopGatewayToolCall,
} from "@coop-code/shared/mcpToolPrewarm";
import {
  mergePlanInputPayloads,
  normalizePlanToolName,
  stripPlanToolActionPrefix,
} from "@coop-code/shared/planToolNormalizer";

export type PlanChannelSource =
  | "task_plan"
  | "acp_plan"
  | "todo_write"
  | "update_plan"
  | "update_steps";

export type CanonicalPlanChannelTool =
  | "task_plan"
  | "todowrite"
  | "update_plan"
  | "update_steps"
  | "acp_plan";

export type TodoListPlanArtifact = Extract<
  OrchestrationV2PlanArtifact,
  { readonly kind: "todo_list" }
>;

export interface ResolveTodoPlanMergeBaselineInput {
  readonly mode: "replace" | "merge";
  readonly plans: ReadonlyArray<OrchestrationV2PlanArtifact>;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly currentRunId: RunId | null;
  readonly isAuthoritativePlanId?: (planId: PlanId) => boolean;
}

export interface TodoPlanMergeBaseline {
  readonly currentRunPlan: TodoListPlanArtifact | undefined;
  readonly baselinePlan: TodoListPlanArtifact | undefined;
  readonly existingSteps: ReadonlyArray<OrchestrationV2PlanStep> | undefined;
  readonly explanation: string | undefined;
}

export interface PlanChannelToolInput {
  readonly toolName?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly input?: unknown;
  readonly rawInput?: unknown;
  readonly output?: unknown;
  readonly content?: unknown;
}

export interface NormalizedPlanChannelUpdate {
  readonly channel: PlanChannelSource;
  readonly tool: CanonicalPlanChannelTool;
  readonly mode: "replace" | "merge";
  readonly steps: ReadonlyArray<OrchestrationV2PlanStep>;
  readonly explicitStepIndices?: ReadonlySet<number>;
  readonly explanation?: string;
}

export interface PlanStepMergeInput {
  readonly mode: "replace" | "merge";
  readonly steps: ReadonlyArray<OrchestrationV2PlanStep>;
  readonly explicitStepIndices?: ReadonlySet<number>;
}

type ParsedPlanStepStatus = OrchestrationV2PlanStep["status"] | "cancelled";

const MCP_GATEWAY_TOOL_RE = /^mcp_+[a-z0-9._-]+_coop_tool_call$/i;

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readStepId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return readTrimmedString(value);
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  const direct = asPlainObject(value);
  if (direct) return direct;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      return asPlainObject(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      return asPlainObject(JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)));
    } catch {
      return null;
    }
  }
  return null;
}

function normalizeStepText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function normalizeStepTextKey(text: string): string {
  return normalizeStepText(text).toLowerCase();
}

function parsePlanStepStatus(raw: unknown): ParsedPlanStepStatus {
  const value = readTrimmedString(raw)?.toLowerCase();
  if (!value) return "pending";
  if (value === "cancelled" || value === "canceled" || value === "skipped") return "cancelled";
  if (value === "failed" || value === "error" || value === "interrupted") return "failed";
  if (value === "completed" || value === "done" || value === "finished") return "completed";
  if (
    value === "in_progress" ||
    value === "in-progress" ||
    value === "inprogress" ||
    value === "running" ||
    value === "active" ||
    value === "working" ||
    value === "waiting" ||
    value === "preparing" ||
    value === "starting"
  ) {
    return "running";
  }
  return "pending";
}

function cleanToolName(rawName: string): string {
  return stripPlanToolActionPrefix(
    rawName
      .trim()
      .replace(/^Co-op Code\s+/i, "")
      .replace(/\s+(?:complete|completed)\s*$/i, "")
      .trim(),
  );
}

function isGatewayToolCallName(toolName: string | null | undefined): boolean {
  if (!toolName) return false;
  const cleaned = cleanToolName(toolName);
  if (!cleaned) return false;
  const stripped = stripCoopToolPrefix(cleaned).toLowerCase();
  if (stripped === COOP_TOOL_CALL_NAME) return true;
  if (MCP_GATEWAY_TOOL_RE.test(cleaned)) return true;
  const tail = cleaned
    .toLowerCase()
    .split(/[/:.]|__/)
    .at(-1);
  return tail === COOP_TOOL_CALL_NAME;
}

function resolveCanonicalPlanTool(
  rawName: string | null | undefined,
): "task_plan" | "todowrite" | "update_plan" | "update_steps" | null {
  if (!rawName) return null;
  const cleaned = cleanToolName(rawName);
  if (!cleaned) return null;
  const mapped =
    normalizePlanToolName(cleaned) ?? normalizePlanToolName(stripCoopToolPrefix(cleaned));
  if (
    mapped === "task_plan" ||
    mapped === "todowrite" ||
    mapped === "update_plan" ||
    mapped === "update_steps"
  ) {
    return mapped;
  }
  return null;
}

function extractGatewayEnvelope(value: unknown, depth = 0): Record<string, unknown> | null {
  if (depth >= 3 || value === null || value === undefined) return null;
  const record = parseJsonObject(value);
  if (!record) return null;
  if (
    typeof record.tool === "string" ||
    typeof record.toolName === "string" ||
    typeof record.name === "string"
  ) {
    return record;
  }
  for (const key of ["arguments", "args", "params", "input", "rawInput"] as const) {
    if (record[key] === undefined) continue;
    const nested = extractGatewayEnvelope(record[key], depth + 1);
    if (nested) return nested;
  }
  return null;
}

function unwrapPlanGatewayInput(input: PlanChannelToolInput): PlanChannelToolInput {
  if (!isGatewayToolCallName(input.toolName) && !isGatewayToolCallName(input.title)) {
    return input;
  }
  const envelope = extractGatewayEnvelope(input.rawInput) ?? extractGatewayEnvelope(input.input);
  if (envelope) {
    const targetTool =
      readTrimmedString(envelope.tool) ??
      readTrimmedString(envelope.toolName) ??
      readTrimmedString(envelope.name);
    if (targetTool) {
      const targetArgs =
        envelope.args ?? envelope.arguments ?? envelope.params ?? envelope.input ?? undefined;
      return {
        toolName: targetTool,
        title: null,
        input: targetArgs ?? envelope,
        output: input.output,
        content: input.content,
      };
    }
  }
  const fallback = unwrapCoopGatewayToolCall(
    input.toolName ?? input.title,
    input.rawInput ?? input.input,
  );
  if (fallback && !fallback.isHelp && fallback.tool !== COOP_TOOL_CALL_NAME) {
    return {
      toolName: fallback.tool,
      title: null,
      input: fallback.args ?? input.input,
      output: input.output,
      content: input.content,
    };
  }
  return { toolName: null, title: null, output: input.output, content: input.content };
}

function parseChannelStepEntries(
  entries: ReadonlyArray<unknown>,
  titleKeys: ReadonlyArray<string>,
  defaultIdPrefix = "",
): {
  readonly steps: Array<OrchestrationV2PlanStep>;
  readonly explicitStepIndices: Set<number>;
  readonly cancelledCount: number;
} {
  const steps: Array<OrchestrationV2PlanStep> = [];
  const explicitStepIndices = new Set<number>();
  let cancelledCount = 0;
  for (let idx = 0; idx < entries.length; idx++) {
    const obj = asPlainObject(entries[idx]);
    if (!obj) continue;
    let text: string | undefined;
    for (const key of titleKeys) {
      text = readTrimmedString(obj[key]);
      if (text) break;
    }
    if (!text) continue;
    const status = parsePlanStepStatus(obj.status);
    if (status === "cancelled") {
      cancelledCount++;
      continue;
    }
    const explicitId = readStepId(obj.id);
    if (explicitId !== undefined) {
      explicitStepIndices.add(steps.length);
    }
    steps.push({ id: explicitId ?? `${defaultIdPrefix}${idx + 1}`, text, status });
  }
  return { steps, explicitStepIndices, cancelledCount };
}

export function normalizeAcpPlanChannelEntries(
  entries: ReadonlyArray<unknown>,
): Array<OrchestrationV2PlanStep> {
  return parseChannelStepEntries(entries, ["content", "title", "text", "step"], "acp-step-").steps;
}

export function normalizePlanChannelFromToolItem(
  input: PlanChannelToolInput,
): NormalizedPlanChannelUpdate | null {
  const unwrapped = unwrapPlanGatewayInput(input);
  const tool =
    resolveCanonicalPlanTool(unwrapped.toolName) ?? resolveCanonicalPlanTool(unwrapped.title);
  if (!tool) return null;
  const record = mergePlanInputPayloads(
    unwrapped.rawInput,
    unwrapped.input,
    unwrapped.content,
    unwrapped.output,
  );
  if (!record) return null;
  const explanation = readTrimmedString(record.explanation);

  if (tool === "task_plan") {
    const rawEntries = Array.isArray(record.steps)
      ? record.steps
      : Array.isArray(record.todos)
        ? record.todos
        : Array.isArray(record.plan)
          ? record.plan
          : null;
    if (!rawEntries) return null;
    const mode = readTrimmedString(record.mode)?.toLowerCase() === "merge" ? "merge" : "replace";
    const parsed = parseChannelStepEntries(rawEntries, ["title", "text", "content", "step"]);
    if (parsed.steps.length === 0 && parsed.cancelledCount === 0 && rawEntries.length > 0) {
      return null;
    }
    return {
      channel: "task_plan",
      tool,
      mode,
      steps: parsed.steps,
      explicitStepIndices: parsed.explicitStepIndices,
      ...(explanation ? { explanation } : {}),
    };
  }

  if (tool === "todowrite") {
    const rawEntries = Array.isArray(record.todos)
      ? record.todos
      : Array.isArray(record.steps)
        ? record.steps
        : Array.isArray(record.plan)
          ? record.plan
          : null;
    if (!rawEntries || rawEntries.length === 0) return null;
    const parsed = parseChannelStepEntries(rawEntries, ["content", "title", "text", "step"]);
    if (parsed.steps.length === 0 && parsed.cancelledCount === 0) return null;
    return {
      channel: "todo_write",
      tool,
      mode: "replace",
      steps: parsed.steps,
      explicitStepIndices: parsed.explicitStepIndices,
      ...(explanation ? { explanation } : {}),
    };
  }

  if (tool === "update_steps") {
    const rawEntries = Array.isArray(record.steps)
      ? record.steps
      : Array.isArray(record.plan)
        ? record.plan
        : Array.isArray(record.todos)
          ? record.todos
          : null;
    if (!rawEntries) return null;
    const parsed = parseChannelStepEntries(rawEntries, ["title", "text", "content", "step"]);
    if (parsed.steps.length === 0 && parsed.cancelledCount === 0 && rawEntries.length > 0) {
      return null;
    }
    return {
      channel: "update_steps",
      tool,
      mode: "replace",
      steps: parsed.steps,
      explicitStepIndices: parsed.explicitStepIndices,
      ...(explanation ? { explanation } : {}),
    };
  }

  const rawEntries = Array.isArray(record.plan)
    ? record.plan
    : Array.isArray(record.steps)
      ? record.steps
      : null;
  if (!rawEntries) return null;
  const parsed = parseChannelStepEntries(rawEntries, ["step", "title", "text", "content"]);
  if (parsed.steps.length === 0 && parsed.cancelledCount === 0 && rawEntries.length > 0) {
    return null;
  }
  return {
    channel: "update_plan",
    tool,
    mode: "replace",
    steps: parsed.steps,
    explicitStepIndices: parsed.explicitStepIndices,
    ...(explanation ? { explanation } : {}),
  };
}

export function arePlanStepSnapshotsEqual(
  left: ReadonlyArray<Pick<OrchestrationV2PlanStep, "text" | "status">>,
  right: ReadonlyArray<Pick<OrchestrationV2PlanStep, "text" | "status">>,
): boolean {
  if (left.length !== right.length) return false;
  return left.every(
    (step, index) =>
      normalizeStepText(step.text) === normalizeStepText(right[index]!.text) &&
      step.status === right[index]!.status,
  );
}

export function mergePlanChannelSteps(
  existingSteps: ReadonlyArray<OrchestrationV2PlanStep> | undefined,
  normalized: PlanStepMergeInput,
): Array<OrchestrationV2PlanStep> {
  const incoming: Array<OrchestrationV2PlanStep> = normalized.steps.map((step) => ({
    id: step.id,
    text: step.text,
    status: step.status,
  }));
  if (normalized.mode !== "merge" || !existingSteps || existingSteps.length === 0) {
    return incoming;
  }
  const merged: Array<OrchestrationV2PlanStep> = existingSteps.map((step) => ({ ...step }));
  const indexById = new Map<string, number>();
  const indexByText = new Map<string, number>();
  for (let i = 0; i < merged.length; i++) {
    const step = merged[i]!;
    indexById.set(step.id, i);
    const key = normalizeStepTextKey(step.text);
    if (!indexByText.has(key)) indexByText.set(key, i);
  }
  let nextAutoId = merged.length + 1;
  const allocateUniqueId = (preferred: string): string => {
    if (!indexById.has(preferred)) return preferred;
    while (indexById.has(String(nextAutoId))) nextAutoId++;
    const allocated = String(nextAutoId);
    nextAutoId++;
    return allocated;
  };
  for (let i = 0; i < incoming.length; i++) {
    const step = incoming[i]!;
    const hasExplicitId =
      normalized.explicitStepIndices === undefined || normalized.explicitStepIndices.has(i);
    const textKey = normalizeStepTextKey(step.text);
    const existingIndex = hasExplicitId
      ? (indexById.get(step.id) ?? indexByText.get(textKey))
      : indexByText.get(textKey);
    if (existingIndex === undefined) {
      const created: OrchestrationV2PlanStep = {
        id: hasExplicitId ? step.id : allocateUniqueId(step.id),
        text: step.text,
        status: step.status,
      };
      const newIndex = merged.length;
      merged.push(created);
      indexById.set(created.id, newIndex);
      if (!indexByText.has(textKey)) indexByText.set(textKey, newIndex);
    } else {
      const existing = merged[existingIndex]!;
      const oldTextKey = normalizeStepTextKey(existing.text);
      merged[existingIndex] = {
        ...existing,
        id: existing.id,
        text: step.text,
        status: step.status,
      };
      if (oldTextKey !== textKey && indexByText.get(oldTextKey) === existingIndex) {
        indexByText.delete(oldTextKey);
      }
      if (!indexByText.has(textKey)) indexByText.set(textKey, existingIndex);
    }
  }
  return merged;
}

function isCompletedTodoPlan(plan: TodoListPlanArtifact): boolean {
  return (
    plan.status === "completed" ||
    (plan.steps.length > 0 && plan.steps.every((step) => step.status === "completed"))
  );
}

export function resolveTodoPlanMergeBaseline(
  input: ResolveTodoPlanMergeBaselineInput,
): TodoPlanMergeBaseline {
  const isAuthoritative = input.isAuthoritativePlanId;
  const currentPlans = input.plans.filter(
    (plan): plan is TodoListPlanArtifact =>
      plan.kind === "todo_list" &&
      plan.runId === input.currentRunId &&
      plan.status !== "superseded",
  );
  const currentRunPlan =
    (isAuthoritative === undefined
      ? undefined
      : currentPlans.findLast((plan) => isAuthoritative(plan.id))) ?? currentPlans.at(-1);
  if (currentRunPlan !== undefined) {
    return {
      currentRunPlan,
      baselinePlan: currentRunPlan,
      existingSteps: currentRunPlan.steps,
      explanation: currentRunPlan.explanation,
    };
  }
  if (input.mode !== "merge" || input.currentRunId === null) {
    return {
      currentRunPlan: undefined,
      baselinePlan: undefined,
      existingSteps: undefined,
      explanation: undefined,
    };
  }
  const currentRun = input.runs.find((run) => run.id === input.currentRunId);
  if (currentRun === undefined || currentRun.freshContext === true) {
    return {
      currentRunPlan: undefined,
      baselinePlan: undefined,
      existingSteps: undefined,
      explanation: undefined,
    };
  }
  let boundaryOrdinal = 0;
  for (const candidate of input.runs) {
    if (
      candidate.ordinal <= currentRun.ordinal &&
      candidate.freshContext === true &&
      candidate.status !== "queued" &&
      candidate.status !== "rolled_back" &&
      !(candidate.status === "cancelled" && candidate.startedAt === null) &&
      candidate.ordinal > boundaryOrdinal
    ) {
      boundaryOrdinal = candidate.ordinal;
    }
  }
  const eligibleRunOrdinals = new Map<RunId, number>();
  for (const candidate of input.runs) {
    if (
      candidate.id !== currentRun.id &&
      candidate.ordinal >= boundaryOrdinal &&
      candidate.ordinal < currentRun.ordinal &&
      candidate.status !== "rolled_back"
    ) {
      eligibleRunOrdinals.set(candidate.id, candidate.ordinal);
    }
  }
  if (eligibleRunOrdinals.size === 0) {
    return {
      currentRunPlan: undefined,
      baselinePlan: undefined,
      existingSteps: undefined,
      explanation: undefined,
    };
  }
  let latestPlan: TodoListPlanArtifact | undefined;
  let latestPlanOrdinal = -1;
  let latestPlanAuthoritative = false;
  for (const plan of input.plans) {
    if (plan.kind !== "todo_list" || plan.status === "superseded" || plan.runId === null) {
      continue;
    }
    const runOrdinal = eligibleRunOrdinals.get(plan.runId);
    if (runOrdinal === undefined || runOrdinal < latestPlanOrdinal) {
      continue;
    }
    const authoritative = isAuthoritative?.(plan.id) === true;
    if (runOrdinal === latestPlanOrdinal && latestPlanAuthoritative && !authoritative) {
      continue;
    }
    latestPlan = plan;
    latestPlanOrdinal = runOrdinal;
    latestPlanAuthoritative = authoritative;
  }
  if (latestPlan === undefined || isCompletedTodoPlan(latestPlan)) {
    return {
      currentRunPlan: undefined,
      baselinePlan: undefined,
      existingSteps: undefined,
      explanation: undefined,
    };
  }
  return {
    currentRunPlan: undefined,
    baselinePlan: latestPlan,
    existingSteps: latestPlan.steps,
    explanation: latestPlan.explanation,
  };
}
