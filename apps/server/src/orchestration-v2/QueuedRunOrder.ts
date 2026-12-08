import type {
  MessageId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@coop-code/contracts";
import * as DateTime from "effect/DateTime";

export function automaticCompletionMessageIds(
  messages: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "id" | "delegatedCompletion">>,
): ReadonlySet<MessageId> {
  const ids = new Set<MessageId>();
  for (const message of messages) {
    if (message.delegatedCompletion !== undefined) {
      ids.add(message.id);
    }
  }
  return ids;
}

export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
  completionMessageIds?: ReadonlySet<MessageId>,
): boolean {
  if (completionMessageIds !== undefined) {
    return completionMessageIds.has(run.userMessageId);
  }
  return projection.messages.some(
    (message) => message.id === run.userMessageId && message.delegatedCompletion !== undefined,
  );
}

export function queuedRunsInDeliveryOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const completionMessageIds = automaticCompletionMessageIds(projection.messages);
  const queued = projection.runs
    .filter((run) => run.status === "queued")
    .toSorted(
      (left, right) =>
        (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
        left.ordinal - right.ordinal,
    );
  const completions = queued.filter((run) => completionMessageIds.has(run.userMessageId));
  const messages = queued.filter((run) => !completionMessageIds.has(run.userMessageId));
  // Completions and messages each keep their queue order and interleave by request time,
  // so neither kind can hold the other back while more of it keeps arriving.
  const ordered: Array<OrchestrationV2Run> = [];
  let completionIndex = 0;
  let messageIndex = 0;
  for (;;) {
    const completion = completions[completionIndex];
    const message = messages[messageIndex];
    if (completion === undefined || message === undefined) {
      return [...ordered, ...completions.slice(completionIndex), ...messages.slice(messageIndex)];
    }
    if (
      DateTime.toEpochMillis(completion.requestedAt) <= DateTime.toEpochMillis(message.requestedAt)
    ) {
      ordered.push(completion);
      completionIndex += 1;
    } else {
      ordered.push(message);
      messageIndex += 1;
    }
  }
}
