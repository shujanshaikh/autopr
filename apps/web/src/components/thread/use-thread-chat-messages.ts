import type { UseChatHelpers } from "@ai-sdk/react";
import { api } from "@autopr/backend/convex/_generated/api";
import { mergePersistedAssistantParts } from "@autopr/shared/assistant-parts";
import {
  firstUserMessageForTitle,
  MAX_THREAD_TITLE_ATTEMPTS,
  threadTitleRetryDelayMs,
} from "@autopr/shared/thread-title";
import type { UIMessage } from "ai";
import { useQuery } from "convex/react";
import { useEffect, useMemo, useState } from "react";

import {
  requestGeneratedThreadTitle,
  shouldRequestThreadMetadata,
  ThreadTitleRequestError,
} from "#/lib/thread-title-generation";

type ThreadTitleState = Parameters<typeof shouldRequestThreadMetadata>[0];

function mergePersistedMessage(
  currentMessage: UIMessage,
  persistedMessage: UIMessage,
  allowPersistedPartRemoval: boolean,
) {
  const nextMetadata = persistedMessage.metadata ?? currentMessage.metadata;
  const nextParts = currentMessage.role === "assistant"
    ? mergePersistedAssistantParts(currentMessage.parts, persistedMessage.parts, {
      allowPersistedRemoval: allowPersistedPartRemoval,
    })
    : persistedMessage.parts.length > currentMessage.parts.length
      ? persistedMessage.parts
      : currentMessage.parts;

  if (nextMetadata === currentMessage.metadata && nextParts === currentMessage.parts) {
    return currentMessage;
  }

  return {
    ...currentMessage,
    metadata: nextMetadata,
    parts: nextParts,
  };
}

function mergePersistedMessages(
  currentMessages: UIMessage[],
  initialMessages: UIMessage[],
  allowPersistedPartRemoval: boolean,
) {
  const currentMessagesById = new Map(
    currentMessages.map((message) => [message.id, message])
  );
  const mergedMessages: UIMessage[] = [];
  const mergedMessageIds = new Set<string>();

  for (const persistedMessage of initialMessages) {
    const currentMessage = currentMessagesById.get(persistedMessage.id);
    mergedMessages.push(currentMessage
      ? mergePersistedMessage(currentMessage, persistedMessage, allowPersistedPartRemoval)
      : persistedMessage);
    mergedMessageIds.add(persistedMessage.id);
  }

  for (const message of currentMessages) {
    if (!mergedMessageIds.has(message.id)) {
      mergedMessages.push(message);
    }
  }

  if (
    mergedMessages.length === currentMessages.length &&
    mergedMessages.every((message, index) => message === currentMessages[index])
  ) {
    return currentMessages;
  }

  return mergedMessages;
}

export function useMergePersistedMessages(
  initialMessages: UIMessage[],
  allowPersistedPartRemoval: boolean,
  setMessages: UseChatHelpers<UIMessage>["setMessages"],
) {
  useEffect(() => {
    setMessages((currentMessages) =>
      mergePersistedMessages(currentMessages, initialMessages, allowPersistedPartRemoval)
    );
  }, [allowPersistedPartRemoval, initialMessages, setMessages]);
}

export function useThreadTitleGeneration({
  projectId,
  threadId,
  title,
  featureBranch,
  worktreeStatus,
  messages,
  startUnloaded,
}: Omit<ThreadTitleState, "threadId"> & {
  projectId: string;
  threadId: string;
  messages: UIMessage[];
  startUnloaded: boolean;
}) {
  const needsMetadata = shouldRequestThreadMetadata({ title, featureBranch, threadId, worktreeStatus });
  const [titleSource, setTitleSource] = useState<{ threadId: string; message: string }>();
  const knownTitleMessage = titleSource?.threadId === threadId ? titleSource.message : undefined;
  const storedTitleMessage = useQuery(
    api.messages.getFirstUserMessageForTitle,
    needsMetadata && startUnloaded && !knownTitleMessage ? { threadId } : "skip",
  );
  const loadedTitleMessage = useMemo(
    () => startUnloaded ? undefined : firstUserMessageForTitle(messages),
    [messages, startUnloaded],
  );
  const firstUserTitleMessage = knownTitleMessage ?? loadedTitleMessage ?? storedTitleMessage ?? undefined;
  if (firstUserTitleMessage && !knownTitleMessage) setTitleSource({ threadId, message: firstUserTitleMessage });
  const [titleGenerationRetry, setTitleGenerationRetry] = useState({
    threadId,
    attempt: 0,
  });
  const titleGenerationAttempt = titleGenerationRetry.threadId === threadId
    ? titleGenerationRetry.attempt
    : 0;

  useEffect(() => {
    if (
      !needsMetadata
      || !firstUserTitleMessage
      || titleGenerationAttempt >= MAX_THREAD_TITLE_ATTEMPTS
    ) {
      return;
    }

    const controller = new AbortController();
    const retryTimer = setTimeout(() => {
      void requestGeneratedThreadTitle({
        projectId,
        threadId,
        message: firstUserTitleMessage,
        signal: controller.signal,
      }).catch((titleError) => {
        if (controller.signal.aborted) return;
        if (titleError instanceof ThreadTitleRequestError && titleError.machinePreparing) return;

        console.error("Could not generate the thread title", {
          message: titleError instanceof Error ? titleError.message : String(titleError),
          attempt: titleGenerationAttempt + 1,
        });
        setTitleGenerationRetry({
          threadId,
          attempt: titleError instanceof ThreadTitleRequestError && !titleError.retryable
            ? MAX_THREAD_TITLE_ATTEMPTS
            : titleGenerationAttempt + 1,
        });
      });
    }, threadTitleRetryDelayMs(titleGenerationAttempt));

    return () => {
      clearTimeout(retryTimer);
      controller.abort();
    };
  }, [
    firstUserTitleMessage,
    needsMetadata,
    projectId,
    threadId,
    titleGenerationAttempt,
  ]);
}
