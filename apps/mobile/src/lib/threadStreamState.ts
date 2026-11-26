import { mergePersistedAssistantParts } from "@autopr/shared/assistant-parts";
import type { UIMessage } from "ai";

export type ThreadDisplayMessage = {
  messageId: string;
  role: string;
  parts: unknown[];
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
    // Convex stores parts untyped; they are the UIMessage parts the agent task wrote.
    parts: mergePersistedAssistantParts(
      streamingAssistantMessage.parts as UIMessage["parts"],
      persistedMessage.parts as UIMessage["parts"],
      { allowPersistedRemoval: allowPersistedPartRemoval },
    ),
    metadata: persistedMessage.metadata ?? streamingAssistantMessage.metadata,
  };

  return next;
}
