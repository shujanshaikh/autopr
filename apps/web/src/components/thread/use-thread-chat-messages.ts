import type { UseChatHelpers } from "@ai-sdk/react";
import {
  getAssistantContextUsage,
  getAssistantRunUsage,
} from "@autopr/shared/assistant-message-metadata";
import { mergePersistedAssistantParts } from "@autopr/shared/assistant-parts";
import {
  firstUserMessageForTitle,
  MAX_THREAD_TITLE_ATTEMPTS,
  threadTitleRetryDelayMs,
} from "@autopr/shared/thread-title";
import type { UIMessage } from "ai";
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
}: Omit<ThreadTitleState, "threadId"> & {
  projectId: string;
  threadId: string;
  messages: UIMessage[];
}) {
  const firstUserTitleMessage = useMemo(
    () => firstUserMessageForTitle(messages),
    [messages],
  );
  const [titleGenerationRetry, setTitleGenerationRetry] = useState({
    threadId,
    attempt: 0,
  });
  const titleGenerationAttempt = titleGenerationRetry.threadId === threadId
    ? titleGenerationRetry.attempt
    : 0;

  useEffect(() => {
    if (
      !shouldRequestThreadMetadata({
        title,
        featureBranch,
        threadId,
        worktreeStatus,
      })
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
    projectId,
    title,
    featureBranch,
    threadId,
    worktreeStatus,
    titleGenerationAttempt,
  ]);
}

export function useThreadTokenUsage(messages: UIMessage[]) {
  const currentContextUsage = useMemo(() => {
    const latestAssistantWithUsage = messages.findLast((message) =>
      message.role === "assistant" && getAssistantContextUsage(message.metadata) !== null
    );

    return getAssistantContextUsage(latestAssistantWithUsage?.metadata) ?? {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
    };
  }, [messages]);
  const threadTotalProcessedTokens = useMemo(() => {
    return messages.reduce((total, message) => {
      if (message.role !== "assistant") {
        return total;
      }

      return total + (getAssistantRunUsage(message.metadata)?.totalTokens ?? 0);
    }, 0);
  }, [messages]);

  return { currentContextUsage, threadTotalProcessedTokens };
}
