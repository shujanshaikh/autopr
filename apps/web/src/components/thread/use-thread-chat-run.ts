import type { UseChatHelpers } from "@ai-sdk/react";
import { withAssistantRunMetadata } from "@autopr/shared/assistant-message-metadata";
import { TRIGGER_RUN_ID_HEADER } from "@autopr/shared/run-stream";
import { threadApi } from "@autopr/shared/web-api";
import { useAccessToken } from "@workos/authkit-tanstack-react-start/client";
import type { ChatStatus, PrepareReconnectToStreamRequest, UIMessage } from "ai";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useActiveRunTimer } from "#/components/thread/use-active-run-timer";
import type { AgentChatClientInput } from "#/lib/trigger-agent-contract";
import { TriggerChatTransport } from "#/lib/trigger-chat-transport";
import { UIMessageStreamProtocolTransport } from "#/lib/ui-message-stream-protocol";

type ChatHelpers = UseChatHelpers<UIMessage>;
type ActiveRun = ReturnType<typeof useActiveRun>;

export function isExpectedStreamAbort(error: unknown) {
  return (
    error instanceof DOMException && error.name === "AbortError"
  ) || (
    error instanceof Error &&
    (error.name === "AbortError" || error.message.includes("BodyStreamBuffer was aborted"))
  );
}

export function useActiveRun(currentRunId: string | undefined) {
  const activeRunIdRef = useRef(currentRunId);
  const previousRunIdRef = useRef(currentRunId);
  const timer = useActiveRunTimer();
  const [resumedRunIds] = useState(() => new Set<string>());

  useLayoutEffect(() => {
    if (currentRunId) {
      activeRunIdRef.current = currentRunId;
    }
  });

  return { activeRunIdRef, previousRunIdRef, resumedRunIds, ...timer };
}

export function useThreadChatTransport({
  projectId,
  threadId,
  clientData,
  run,
}: {
  projectId: string;
  threadId: string;
  clientData: AgentChatClientInput;
  run: ActiveRun;
}) {
  const { activeRunIdRef, resumedRunIds, ensureRunStarted, clearRun } = run;
  const { getAccessToken: getWorkOSAccessToken } = useAccessToken();
  const agentApi = threadApi(projectId, threadId, "/agent");

  const getRunStreamApi = useCallback(
    (runId: string) => `${agentApi}/${encodeURIComponent(runId)}/stream`,
    [agentApi],
  );

  const getRunApi = useCallback(
    (runId: string) => `${agentApi}/${encodeURIComponent(runId)}`,
    [agentApi],
  );

  const handleChatSendMessage = useCallback((response: Response) => {
    const triggerRunId = response.headers.get(TRIGGER_RUN_ID_HEADER);
    if (triggerRunId) {
      activeRunIdRef.current = triggerRunId;
      resumedRunIds.add(triggerRunId);
      ensureRunStarted(Date.now());
    }
  }, [ensureRunStarted]);

  const handleChatEnd = useCallback(() => {
    activeRunIdRef.current = undefined;
    clearRun();
  }, [clearRun]);

  const prepareReconnectToStreamRequest = useCallback<PrepareReconnectToStreamRequest>(
    (options) => {
      const runId = activeRunIdRef.current;

      if (!runId) {
        throw new Error("No active Trigger.dev run ID found");
      }

      return {
        ...options,
        api: getRunStreamApi(runId),
      };
    },
    [getRunStreamApi],
  );

  const transport = useMemo(
    () => new UIMessageStreamProtocolTransport<UIMessage>(new TriggerChatTransport<UIMessage>({
        api: agentApi,
        onChatSendMessage: handleChatSendMessage,
        onChatEnd: handleChatEnd,
        prepareSendMessagesRequest: async (options) => {
          await getWorkOSAccessToken();

          return {
            api: options.api,
            body: {
              message: options.messages[options.messages.length - 1],
              ...clientData,
            },
            headers: options.headers,
            credentials: options.credentials,
          };
        },
        prepareReconnectToStreamRequest,
      })),
    [
      agentApi,
      handleChatEnd,
      handleChatSendMessage,
      prepareReconnectToStreamRequest,
      getWorkOSAccessToken,
      clientData,
    ],
  );

  return { transport, getRunApi };
}

export function useTaskRunResume({
  currentRunId,
  status,
  hasPersistedLastAssistantMessage,
  runningAssistantMessageId,
  resumeStream,
  setMessages,
  run,
}: {
  currentRunId?: string;
  status: ChatStatus;
  hasPersistedLastAssistantMessage: boolean;
  runningAssistantMessageId?: string;
  resumeStream: ChatHelpers["resumeStream"];
  setMessages: ChatHelpers["setMessages"];
  run: ActiveRun;
}) {
  const { activeRunIdRef, resumedRunIds } = run;

  useEffect(() => {
    if (
      !currentRunId ||
      (status !== "ready" && status !== "error") ||
      resumedRunIds.has(currentRunId)
    ) {
      return;
    }

    resumedRunIds.add(currentRunId);

    if (runningAssistantMessageId) {
      activeRunIdRef.current = currentRunId;
      setMessages((messages) => messages.map((message) =>
        message.id === runningAssistantMessageId ? { ...message, parts: [] } : message));
    } else if (hasPersistedLastAssistantMessage) {
      activeRunIdRef.current = undefined;
      return;
    }

    void resumeStream();
  }, [
    currentRunId,
    hasPersistedLastAssistantMessage,
    runningAssistantMessageId,
    resumeStream,
    setMessages,
    status,
  ]);
}

export function useRunTimerSync({
  currentRunId,
  serverStreaming,
  busy,
  run,
}: {
  currentRunId?: string;
  serverStreaming: boolean;
  busy: boolean;
  run: ActiveRun;
}) {
  const { activeRunIdRef, previousRunIdRef, startNewRun, ensureRunStarted, clearRun } = run;

  useEffect(() => {
    const previousRunId = previousRunIdRef.current;
    previousRunIdRef.current = currentRunId;

    if (serverStreaming || busy) {
      if (currentRunId && previousRunId && currentRunId !== previousRunId) {
        startNewRun(Date.now());
      } else {
        ensureRunStarted(Date.now());
      }
      return;
    }

    if (!activeRunIdRef.current) {
      clearRun();
    }
  }, [busy, clearRun, currentRunId, ensureRunStarted, serverStreaming, startNewRun]);
}

export function useStopGeneration({
  busy,
  getRunApi,
  chat,
  run,
}: {
  busy: boolean;
  getRunApi: (runId: string) => string;
  chat: Pick<ChatHelpers, "messages" | "clearError" | "setMessages" | "stop">;
  run: ActiveRun;
}) {
  const { messages, clearError, setMessages, stop } = chat;
  const { activeRunIdRef, startedAtRef: activeRunStartedAtRef, clearRun } = run;
  const pendingStopRef = useRef<Promise<void> | null>(null);

  const stopGeneration = useCallback(() => {
    const runId = activeRunIdRef.current;
    const assistantMessage = busy ? messages.findLast((message) => message.role === "assistant") : undefined;
    const runStartedAt = activeRunStartedAtRef.current;
    const runCompletedAt = Date.now();
    const assistantMetadata =
      assistantMessage && runStartedAt !== undefined
        ? withAssistantRunMetadata(assistantMessage.metadata, {
            startedAt: runStartedAt,
            completedAt: runCompletedAt,
            durationSeconds: Math.max(0, Math.round((runCompletedAt - runStartedAt) / 1000)),
          })
        : assistantMessage?.metadata;

    try {
      stop();
    } catch (stopError) {
      if (!isExpectedStreamAbort(stopError)) {
        throw stopError;
      }
    }

    clearError();
    clearRun();

    if (assistantMessage && assistantMetadata !== assistantMessage.metadata) {
      setMessages((currentMessages) =>
        currentMessages.map((message) =>
          message.id === assistantMessage.id
            ? { ...message, metadata: assistantMetadata }
            : message
        )
      );
    }

    if (!runId) {
      return;
    }

    activeRunIdRef.current = undefined;

    const stopPromise = fetch(getRunApi(runId), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        assistantMessage: assistantMessage
          ? {
              id: assistantMessage.id,
              parts: assistantMessage.parts,
              metadata: assistantMetadata,
            }
          : undefined,
      }),
    })
      .then((response) => {
        if (!response.ok) {
          throw new Error(`Failed to cancel Trigger.dev run: ${response.status}`);
        }
      })
      .catch((cancelError) => {
        activeRunIdRef.current ??= runId;
        console.error("Failed to cancel Trigger.dev run", cancelError);
      })
      .finally(() => {
        if (pendingStopRef.current === stopPromise) {
          pendingStopRef.current = null;
        }
      });

    pendingStopRef.current = stopPromise;
  }, [
    busy,
    clearError,
    getRunApi,
    messages,
    clearRun,
    setMessages,
    stop,
  ]);

  return { stopGeneration, pendingStopRef };
}
