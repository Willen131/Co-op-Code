import type {
  MessageId,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  RunId,
} from "@coop-code/contracts";
import { subagentResultForRun } from "@coop-code/provider-core/server/subagentProjection";
import * as Effect from "effect/Effect";

export const interruptedRelayResult = Effect.fn("InterruptedRelay.result")(function* <E, R>(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems" | "providerTurns">,
  run: OrchestrationV2Run,
  stored: string | null,
  readTools: (
    filter: ReturnType<typeof interruptedRelayFilter>,
  ) => Effect.Effect<Pick<OrchestrationV2ThreadProjection, "turnItems">, E, R>,
) {
  // Only the turn item carries phase, but either copy can supply the result text.
  const progress = new Set<MessageId>();
  let storedProgress = false;
  for (const item of projection.turnItems) {
    if (
      item.runId === run.id &&
      item.type === "assistant_message" &&
      (item.phase === "commentary" ||
        item.phase === "partial_answer" ||
        item.streaming ||
        item.status === "running" ||
        item.status === "interrupted")
    ) {
      progress.add(item.messageId);
      storedProgress ||= stored === item.text;
    }
  }
  for (const message of projection.messages) {
    if (message.runId !== run.id || message.role !== "assistant") continue;
    if (message.streaming || progress.has(message.id)) {
      progress.add(message.id);
      storedProgress ||= stored === message.text;
    }
  }
  const result = subagentResultForRun(
    {
      providerTurns: projection.providerTurns,
      messages: projection.messages.filter((message) => !progress.has(message.id)),
      turnItems: projection.turnItems.filter(
        (item) => item.type !== "assistant_message" || !progress.has(item.messageId),
      ),
    },
    run,
  );
  if (
    stored?.trim() &&
    stored.trim() !== "Child task ended with status interrupted." &&
    !storedProgress &&
    stored !== result.text &&
    // A previously stored progress message can include the provider's executed-model note.
    (progress.size === 0 || stored !== subagentResultForRun(projection, run).text)
  ) {
    return { text: stored, turnItemId: null };
  }
  const request = projection.turnItems.findLast(
    (item) =>
      item.runId === run.id && item.type === "run_interrupt_request" && item.status === "completed",
  );
  const reason = request?.type === "run_interrupt_request" ? request.message : null;
  const budget =
    reason === "Tool step budget hard limit reached." ||
    reason === "Context budget hard limit reached.";
  const hasReport = result.messageId !== null || result.turnItemId !== null;
  const report = projection.turnItems.find((item) => item.id === result.turnItemId);
  // Claude can complete an unphased update just before issuing a tool call.
  if (
    hasReport &&
    (!budget ||
      report?.type !== "assistant_message" ||
      report.phase !== undefined ||
      report.status !== "completed")
  )
    return result;

  const { turnItems } = yield* readTools(interruptedRelayFilter(run.id));
  const summary = interruptedRelaySummary(
    run.id,
    turnItems,
    budget ||
      reason === "Stopped by user" ||
      reason === "Repeated identical tool call loop detected."
      ? reason
      : "No interruption reason available.",
    report?.ordinal,
  );
  if (!hasReport) return { text: summary.text, turnItemId: null };
  return summary.newerTool ? { ...result, text: result.text + "\n\n" + summary.text } : result;
});

const relayToolTypes = [
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
] as const;

function interruptedRelayFilter(runId: RunId) {
  return {
    turnItemRunIds: [runId],
    turnItemTypes: relayToolTypes,
    turnItemStatuses: ["completed"],
  } as const;
}

function interruptedRelaySummary(
  runId: RunId,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  reason: string,
  reportOrdinal: number | undefined,
) {
  let newerTool = false;
  const counts = new Map<string, number>();
  const files = new Set<string>();
  for (const item of items) {
    if (item.runId !== runId || item.status !== "completed") continue;
    if (relayToolTypes.some((type) => type === item.type)) {
      newerTool ||= reportOrdinal !== undefined && item.ordinal > reportOrdinal;
      counts.set(item.type, (counts.get(item.type) ?? 0) + 1);
      if (item.type !== "file_change") continue;
      for (const path of item.changes?.length
        ? item.changes.map((change) => change.path)
        : [item.fileName]) {
        if (files.size >= 4) break;
        const name = path.split(/[\\/]/).at(-1);
        if (name && /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,63}$/u.test(name)) files.add(name);
      }
    }
  }
  const tools = Array.from(counts, ([type, count]) => type + " × " + count);
  const text = [
    "Interrupted. Relay needed. " + reason,
    tools.length
      ? "Completed tool records: " + tools.join(", ")
      : "No completed tool records found.",
    ...(files.size ? ["File changes: " + Array.from(files).join(", ")] : []),
    newerTool
      ? "Tools completed after this reply. Check the child thread before resuming."
      : "No final report. Check the child thread before resuming.",
  ].join("\n");
  return { text, newerTool };
}
