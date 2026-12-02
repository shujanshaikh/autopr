import type { UseChatHelpers } from "@ai-sdk/react";
import { withAssistantRunMetadata } from "@autopr/shared/assistant-message-metadata";
import { TRIGGER_RUN_ID_HEADER } from "@autopr/shared/run-stream";
import { threadApi } from "@autopr/shared/web-api";
import {
  useTriggerChatTransport,
  type ChatTransportEvent,
} from "@trigger.dev/sdk/chat/react";
import { useAccessToken } from "@workos/authkit-tanstack-react-start/client";
import type { ChatStatus, PrepareReconnectToStreamRequest, UIMessage } from "ai";
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useActiveRunTimer } from "#/components/thread/use-active-run-timer";
import { fetchJson } from "#/lib/fetch-json";
import {
  AGENT_CHAT_OPERATION_HEADER,
  AGENT_CHAT_TASK_ID,
  type AgentChatClientInput,
} from "#/lib/trigger-agent-contract";
import { TriggerChatTransport } from "#/lib/trigger-chat-transport";
import {
  restorePersistedAssistantTail,
  runTriggerSessionReconnectAttempt,
  triggerSessionHydration,
  triggerSessionReconnectDelayMs,
} from "#/lib/trigger-session-reconnect";
import { UIMessageStreamProtocolTransport } from "#/lib/ui-message-stream-protocol";
import { useLatestRef } from "#/lib/use-latest-ref";
import { setWorkOSAccessTokenHeader } from "#/lib/workos-access-token";

type ChatHelpers = UseChatHelpers<UIMessage>;
type ActiveRun = ReturnType<typeof useActiveRun>;
type SessionRunRefs = ReturnType<typeof useSessionRunRefs>;
type SessionTransport = ReturnType<typeof useTriggerChatTransport>;
type ThreadSessionState = {
  isLive?: boolean;
  triggerSessionLastEventId?: string;
} | null | undefined;

export function isExpectedStreamAbort(error: unknown) {
  return (
    error instanceof DOMException && error.name === "AbortError"
  ) || (
    error instanceof Error &&
    (error.name === "AbortError" || error.message.includes("BodyStreamBuffer was aborted"))
  );
}

function clearSessionReconnectTimer(timerRef: RefObject<ReturnType<typeof setTimeout> | undefined>) {
  if (timerRef.current) {
    clearTimeout(timerRef.current);
    timerRef.current = undefined;
  }
}

export function useAgentSessionTokenRequest(agentApi: string) {
  const { getAccessToken } = useAccessToken();
  const getAccessTokenRef = useLatestRef(getAccessToken);

  return useCallback(
    async (
      operation: "start-session" | "access-token",
      clientData?: AgentChatClientInput,
    ) => {
      const workOSAccessToken = await getAccessTokenRef.current();
      const headers = setWorkOSAccessTokenHeader(
        new Headers({ "Content-Type": "application/json" }),
        workOSAccessToken,
      );
      const errorMessage = operation === "start-session"
        ? "Could not start the agent chat."
        : "Could not refresh the agent chat token.";
      const result = await fetchJson<{ publicAccessToken?: string }>(agentApi, {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: JSON.stringify({
          operation,
          ...(operation === "start-session" ? { clientData } : {}),
        }),
        errorMessage,
      });

      if (!result.publicAccessToken) {
        throw new Error(errorMessage);
      }

      return result.publicAccessToken;
    },
    [agentApi],
  );
}

export function useActiveRun(currentRunId: string | undefined, usingSessionTransport: boolean) {
  const activeRunIdRef = useRef(currentRunId);
  const previousRunIdRef = useRef(currentRunId);
  const timer = useActiveRunTimer();
  const [resumedRunIds] = useState(() => new Set<string>());

  useLayoutEffect(() => {
    if (!usingSessionTransport && currentRunId) {
      activeRunIdRef.current = currentRunId;
    }
  });

  return { activeRunIdRef, previousRunIdRef, resumedRunIds, ...timer };
}

export function useSessionRunRefs(thread: ThreadSessionState) {
  const sessionResumeRequestedRef = useRef(false);
  const sessionStopRequestedRef = useRef(false);
  const sessionTurnCompletedRef = useRef(false);
  const sessionReconnectAttemptRef = useRef(0);
  const sessionReconnectTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sessionWasLiveRef = useRef(Boolean(thread?.isLive));
  const sessionThreadStateRef = useLatestRef({
    isLive: Boolean(thread?.isLive),
    lastEventId: thread?.triggerSessionLastEventId,
  });

  return {
    sessionResumeRequestedRef,
    sessionStopRequestedRef,
    sessionTurnCompletedRef,
    sessionReconnectAttemptRef,
    sessionReconnectTimerRef,
    sessionWasLiveRef,
    sessionThreadStateRef,
  };
}

export function useThreadChatTransport({
  projectId,
  threadId,
  lastEventId,
  initialSessionToken,
  usingSessionTransport,
  sessionClientData,
  run,
  session,
}: {
  projectId: string;
  threadId: string;
  lastEventId?: string;
  initialSessionToken?: string;
  usingSessionTransport: boolean;
  sessionClientData: AgentChatClientInput;
  run: ActiveRun;
  session: SessionRunRefs;
}) {
  const { activeRunIdRef, resumedRunIds, startNewRun, ensureRunStarted, clearRun } = run;
  const { sessionStopRequestedRef, sessionTurnCompletedRef, sessionReconnectAttemptRef, sessionReconnectTimerRef } = session;
  const { getAccessToken: getWorkOSAccessToken } = useAccessToken();
  const getWorkOSAccessTokenRef = useLatestRef(getWorkOSAccessToken);
  const agentApi = threadApi(projectId, threadId, "/agent");

  const getRunStreamApi = useCallback(
    (runId: string) => `${agentApi}/${encodeURIComponent(runId)}/stream`,
    [agentApi],
  );

  const getRunApi = useCallback(
    (runId: string) => `${agentApi}/${encodeURIComponent(runId)}`,
    [agentApi],
  );

  const requestAgentSessionToken = useAgentSessionTokenRequest(agentApi);

  const sessionFetch = useCallback(
    async (url: string, init: RequestInit, context: { endpoint: "in" | "out" }) => {
      if (context.endpoint === "out") {
        return await globalThis.fetch(url, init);
      }

      const workOSAccessToken = await getWorkOSAccessTokenRef.current();
      const headers = new Headers(init.headers);
      headers.set(AGENT_CHAT_OPERATION_HEADER, "append");
      setWorkOSAccessTokenHeader(headers, workOSAccessToken);

      return await globalThis.fetch(agentApi, {
        ...init,
        headers,
        credentials: "same-origin",
      });
    },
    [agentApi],
  );

  const handleSessionTransportEvent = useCallback(
    (event: ChatTransportEvent) => {
      if (event.chatId !== threadId) {
        return;
      }

      if (
        event.type === "message-sent" &&
        (event.source === "submit-message" || event.source === "regenerate-message")
      ) {
        sessionStopRequestedRef.current = false;
        sessionTurnCompletedRef.current = false;
        sessionReconnectAttemptRef.current = 0;
        startNewRun(event.timestamp);
      } else if (event.type === "stream-connected" || event.type === "first-chunk") {
        sessionReconnectAttemptRef.current = 0;
      } else if (event.type === "turn-completed") {
        sessionTurnCompletedRef.current = true;
        sessionReconnectAttemptRef.current = 0;
        clearSessionReconnectTimer(sessionReconnectTimerRef);
        activeRunIdRef.current = undefined;
        clearRun();
      }
    },
    [clearRun, startNewRun, threadId],
  );

  const sessionTransport = useTriggerChatTransport({
    task: AGENT_CHAT_TASK_ID,
    clientData: sessionClientData,
    sessions: initialSessionToken
      ? {
          [threadId]: triggerSessionHydration(
            initialSessionToken,
            lastEventId,
          ),
        }
      : undefined,
    accessToken: async () =>
      await requestAgentSessionToken("access-token"),
    startSession: async ({ clientData }) => ({
      publicAccessToken: await requestAgentSessionToken(
        "start-session",
        clientData as AgentChatClientInput,
      ),
    }),
    fetch: sessionFetch,
    onEvent: handleSessionTransportEvent,
  });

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

  const taskTransport = useMemo(
    () => usingSessionTransport ? undefined : new TriggerChatTransport<UIMessage>({
        api: agentApi,
        onChatSendMessage: handleChatSendMessage,
        onChatEnd: handleChatEnd,
        prepareSendMessagesRequest: async (options) => {
          await getWorkOSAccessToken();

          return {
            api: options.api,
            body: {
              message: options.messages[options.messages.length - 1],
              ...sessionClientData,
            },
            headers: options.headers,
            credentials: options.credentials,
          };
        },
        prepareReconnectToStreamRequest,
      }),
    [
      agentApi,
      handleChatEnd,
      handleChatSendMessage,
      prepareReconnectToStreamRequest,
      getWorkOSAccessToken,
      sessionClientData,
      usingSessionTransport,
    ],
  );
  const selectedTransport = taskTransport ?? sessionTransport;
  const transport = useMemo(
    () => new UIMessageStreamProtocolTransport<UIMessage>(selectedTransport),
    [selectedTransport],
  );

  return { transport, sessionTransport, getRunApi };
}

export function useTriggerSessionReconnect({
  threadId,
  isLive,
  lastEventId,
  usingSessionTransport,
  resumeSession,
  status,
  initialMessages,
  sessionTransport,
  chat,
  session,
}: {
  threadId: string;
  isLive?: boolean;
  lastEventId?: string;
  usingSessionTransport: boolean;
  resumeSession: boolean;
  status: ChatStatus;
  initialMessages: UIMessage[];
  sessionTransport: SessionTransport;
  chat: Pick<ChatHelpers, "clearError" | "resumeStream" | "setMessages">;
  session: SessionRunRefs;
}) {
  const { clearError, resumeStream, setMessages } = chat;
  const {
    sessionResumeRequestedRef,
    sessionStopRequestedRef,
    sessionTurnCompletedRef,
    sessionReconnectAttemptRef,
    sessionReconnectTimerRef,
    sessionWasLiveRef,
    sessionThreadStateRef,
  } = session;
  const [sessionReconnectTick, setSessionReconnectTick] = useState(0);

  useEffect(() => {
    const live = Boolean(isLive);

    if (!live) {
      sessionResumeRequestedRef.current = false;
      sessionStopRequestedRef.current = false;
      sessionTurnCompletedRef.current = false;
      sessionReconnectAttemptRef.current = 0;
      clearSessionReconnectTimer(sessionReconnectTimerRef);
    } else if (!sessionWasLiveRef.current) {
      sessionTurnCompletedRef.current = false;
      sessionReconnectAttemptRef.current = 0;
    }

    sessionWasLiveRef.current = live;
  }, [isLive]);

  useEffect(() => {
    if (
      !usingSessionTransport ||
      !resumeSession ||
      !isLive ||
      (status !== "ready" && status !== "error") ||
      sessionResumeRequestedRef.current ||
      sessionStopRequestedRef.current ||
      sessionTurnCompletedRef.current ||
      sessionReconnectTimerRef.current
    ) {
      return;
    }

    let cancelled = false;
    const delay = triggerSessionReconnectDelayMs(
      sessionReconnectAttemptRef.current,
    );
    sessionReconnectAttemptRef.current += 1;
    sessionReconnectTimerRef.current = setTimeout(() => {
      sessionReconnectTimerRef.current = undefined;
      sessionResumeRequestedRef.current = true;

      if (status === "error") {
        const currentSession = sessionTransport.getSession(threadId);
        if (currentSession) {
          sessionTransport.setSession(threadId, {
            ...currentSession,
            lastEventId,
            isStreaming: true,
          });
        }
        setMessages((currentMessages) =>
          restorePersistedAssistantTail(currentMessages, initialMessages)
        );
        clearError();
      }

      const currentSession = sessionTransport.getSession(threadId);
      if (currentSession) {
        sessionTransport.setSession(threadId, {
          ...currentSession,
          isStreaming: true,
        });
      }

      void runTriggerSessionReconnectAttempt({
        resume: resumeStream,
        isSessionLive: () => sessionThreadStateRef.current.isLive,
        isTurnCompleted: () => sessionTurnCompletedRef.current,
      }).then(({ error: resumeError, shouldRetry }) => {
        sessionResumeRequestedRef.current = false;

        if (cancelled) {
          return;
        }

        if (resumeError) {
          console.error("Failed to resume Trigger.dev chat session", resumeError);
        }

        if (shouldRetry) {
          clearError();
          setSessionReconnectTick((tick) => tick + 1);
        }
      });
    }, delay);

    return () => {
      cancelled = true;
      clearSessionReconnectTimer(sessionReconnectTimerRef);
    };
  }, [
    clearError,
    resumeSession,
    resumeStream,
    initialMessages,
    sessionReconnectTick,
    sessionTransport,
    setMessages,
    status,
    lastEventId,
    isLive,
    threadId,
    usingSessionTransport,
  ]);
}

export function useTaskRunResume({
  currentRunId,
  usingSessionTransport,
  status,
  hasPersistedLastAssistantMessage,
  runningAssistantMessageId,
  resumeStream,
  setMessages,
  run,
}: {
  currentRunId?: string;
  usingSessionTransport: boolean;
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
      usingSessionTransport ||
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
    usingSessionTransport,
  ]);
}

export function useRunTimerSync({
  currentRunId,
  serverStreaming,
  busy,
  usingSessionTransport,
  run,
}: {
  currentRunId?: string;
  serverStreaming: boolean;
  busy: boolean;
  usingSessionTransport: boolean;
  run: ActiveRun;
}) {
  const { activeRunIdRef, previousRunIdRef, startNewRun, ensureRunStarted, clearRun } = run;

  useEffect(() => {
    const previousRunId = previousRunIdRef.current;
    previousRunIdRef.current = currentRunId;

    if (serverStreaming || busy) {
      if (!usingSessionTransport && currentRunId && previousRunId && currentRunId !== previousRunId) {
        startNewRun(Date.now());
      } else {
        ensureRunStarted(Date.now());
      }
      return;
    }

    if (usingSessionTransport || !activeRunIdRef.current) {
      clearRun();
    }
  }, [busy, clearRun, currentRunId, ensureRunStarted, serverStreaming, startNewRun, usingSessionTransport]);
}

export function useStopGeneration({
  threadId,
  busy,
  usingSessionTransport,
  sessionTransport,
  getRunApi,
  chat,
  run,
  session,
}: {
  threadId: string;
  busy: boolean;
  usingSessionTransport: boolean;
  sessionTransport: SessionTransport;
  getRunApi: (runId: string) => string;
  chat: Pick<ChatHelpers, "messages" | "clearError" | "setMessages" | "stop">;
  run: ActiveRun;
  session: SessionRunRefs;
}) {
  const { messages, clearError, setMessages, stop } = chat;
  const { activeRunIdRef, startedAtRef: activeRunStartedAtRef, clearRun } = run;
  const { sessionStopRequestedRef } = session;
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

    if (usingSessionTransport) {
      sessionStopRequestedRef.current = true;
    }
    const sessionStop = usingSessionTransport
      ? sessionTransport.stopGeneration(threadId)
      : null;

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

    if (sessionStop) {
      const stopPromise = sessionStop
        .then(() => undefined)
        .catch((stopError) => {
          console.error("Failed to stop Trigger.dev chat session", stopError);
        })
        .finally(() => {
          if (pendingStopRef.current === stopPromise) {
            pendingStopRef.current = null;
          }
        });

      pendingStopRef.current = stopPromise;
      return;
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
    sessionTransport,
    clearRun,
    setMessages,
    stop,
    threadId,
    usingSessionTransport,
  ]);

  return { stopGeneration, pendingStopRef };
}
