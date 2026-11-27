import { mergePersistedAssistantParts } from "@autopr/shared/assistant-parts";
import { isRetryableStatus } from "@autopr/shared/retryable-status";
import type { RunStreamError } from "@autopr/shared/run-stream";
import type { UIMessage } from "ai";

export type ThreadDisplayMessage = {
  messageId: string;
  role: string;
  parts: UIMessage["parts"];
  metadata?: unknown;
  createdAt?: number;
  updatedAt?: number;
};

type ReconcileThreadMessagesOptions = {
  persistedMessages: ThreadDisplayMessage[];
  optimisticUserMessage: ThreadDisplayMessage | null;
  streamingAssistantMessage: ThreadDisplayMessage | null;
  allowPersistedPartRemoval: boolean;
};

export function reconcileThreadMessages({
  persistedMessages,
  optimisticUserMessage,
  streamingAssistantMessage,
  allowPersistedPartRemoval,
}: ReconcileThreadMessagesOptions) {
  const next = [...persistedMessages];

  if (
    optimisticUserMessage
    && !next.some((message) => message.messageId === optimisticUserMessage.messageId)
  ) {
    next.push(optimisticUserMessage);
  }

  if (!streamingAssistantMessage) return next;

  const persistedIndex = next.findIndex(
    (message) => message.messageId === streamingAssistantMessage.messageId,
  );
  if (persistedIndex < 0) {
    next.push(streamingAssistantMessage);
    return next;
  }

  const persistedMessage = next[persistedIndex];
  if (!persistedMessage) return next;

  next[persistedIndex] = {
    ...streamingAssistantMessage,
    ...persistedMessage,
    parts: mergePersistedAssistantParts(
      streamingAssistantMessage.parts,
      persistedMessage.parts,
      { allowPersistedRemoval: allowPersistedPartRemoval },
    ),
    metadata: persistedMessage.metadata ?? streamingAssistantMessage.metadata,
  };

  return next;
}

/**
 * Whether a live run's stream that ended with `error` should be reopened.
 * The stream reader already retries transient failures, so a response status
 * it gave up on (403, 404, ...) is final.
 */
export function shouldReconnectAfterStreamError(error: RunStreamError) {
  return error.reason._tag !== "RunStreamBadStatus" || isRetryableStatus(error.reason.status);
}
