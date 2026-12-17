import type { Chat, UseChatHelpers } from "@ai-sdk/react";
import type { ChatStatus, ChatTransport, UIMessage } from "ai";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { loadChatRuntime, loadedChatRuntime, type ChatRuntime } from "#/lib/chat-runtime-loader";

export type DeferredChatHelpers<UI_MESSAGE extends UIMessage> = Pick<
  UseChatHelpers<UI_MESSAGE>,
  "messages" | "setMessages" | "sendMessage" | "resumeStream" | "stop" | "clearError" | "status" | "error"
>;

interface DeferredChatCallbacks<UI_MESSAGE extends UIMessage> {
  transport: ChatTransport<UI_MESSAGE>;
  onError?: (error: Error) => void;
}

interface DeferredChatOptions<UI_MESSAGE extends UIMessage> extends DeferredChatCallbacks<UI_MESSAGE> {
  id: string;
  messages: UI_MESSAGE[];
}

class DeferredChatSession<UI_MESSAGE extends UIMessage> {
  chat: Chat<UI_MESSAGE> | undefined;
  messages: UI_MESSAGE[];
  loadError: Error | undefined;
  closed = false;
  private loading: Promise<Chat<UI_MESSAGE>> | undefined;
  private readonly chatListeners = new Set<(chat: Chat<UI_MESSAGE>) => void>();

  constructor(
    readonly id: string,
    messages: UI_MESSAGE[],
    private readonly callbacks: () => DeferredChatCallbacks<UI_MESSAGE>,
  ) {
    this.messages = messages;
    const runtime = loadedChatRuntime();
    if (runtime) this.chat = this.create(runtime);
  }

  private create(runtime: ChatRuntime) {
    const callbacks = this.callbacks;
    return new runtime.Chat<UI_MESSAGE>({
      id: this.id,
      messages: this.messages,
      transport: {
        sendMessages: (options) => callbacks().transport.sendMessages(options),
        reconnectToStream: (options) => callbacks().transport.reconnectToStream(options),
      },
      onError: (error) => callbacks().onError?.(error),
    });
  }

  load() {
    if (this.chat) return Promise.resolve(this.chat);
    this.loading ??= loadChatRuntime().then(
      (runtime) => {
        this.loadError = undefined;
        this.loading = undefined;
        const chat = (this.chat ??= this.create(runtime));
        for (const listener of this.chatListeners) listener(chat);
        this.chatListeners.clear();
        return chat;
      },
      (error: unknown) => {
        this.loading = undefined;
        throw error;
      },
    );
    return this.loading;
  }

  get isLoading() {
    return this.loading !== undefined;
  }

  onChat(listener: (chat: Chat<UI_MESSAGE>) => void) {
    if (this.chat) {
      listener(this.chat);
      return () => {};
    }
    this.chatListeners.add(listener);
    return () => {
      this.chatListeners.delete(listener);
    };
  }

  reportLoadError(error: unknown) {
    this.loadError = error instanceof Error ? error : new Error(String(error));
    this.callbacks().onError?.(this.loadError);
  }
}

interface DeferredChatSnapshot<UI_MESSAGE extends UIMessage> {
  session: DeferredChatSession<UI_MESSAGE>;
  messages: UI_MESSAGE[];
  status: ChatStatus;
  error: Error | undefined;
}

function readSnapshot<UI_MESSAGE extends UIMessage>(
  session: DeferredChatSession<UI_MESSAGE>,
): DeferredChatSnapshot<UI_MESSAGE> {
  const chat = session.chat;
  if (chat) return { session, messages: chat.messages, status: chat.status, error: chat.error };
  return { session, messages: session.messages, status: session.loadError ? "error" : "ready", error: session.loadError };
}

function equalSnapshots<UI_MESSAGE extends UIMessage>(
  current: DeferredChatSnapshot<UI_MESSAGE>,
  next: DeferredChatSnapshot<UI_MESSAGE>,
) {
  return current.session === next.session
    && current.messages === next.messages
    && current.status === next.status
    && current.error === next.error;
}

export function useDeferredChat<UI_MESSAGE extends UIMessage>({
  id,
  messages: initialMessages,
  transport,
  onError,
}: DeferredChatOptions<UI_MESSAGE>): DeferredChatHelpers<UI_MESSAGE> {
  const callbacks = useRef<DeferredChatCallbacks<UI_MESSAGE>>({ transport, onError });
  useLayoutEffect(() => {
    callbacks.current = { transport, onError };
  });

  const [readCallbacks] = useState(() => () => callbacks.current);
  const [session, setSession] = useState(() => new DeferredChatSession(id, initialMessages, readCallbacks));
  if (session.id !== id) setSession(new DeferredChatSession(id, initialMessages, readCallbacks));

  const [snapshot, setSnapshot] = useState(() => readSnapshot(session));
  if (snapshot.session !== session) setSnapshot(readSnapshot(session));
  const current = snapshot.session === session ? snapshot : readSnapshot(session);

  const actions = useMemo(() => {
    const publish = () => {
      const next = readSnapshot(session);
      setSnapshot((previous) =>
        previous.session !== session || equalSnapshots(previous, next) ? previous : next);
    };

    const loadChat = () => session.load().catch((error: unknown) => {
      if (!session.closed) {
        session.reportLoadError(error);
        publish();
      }
      throw error;
    });

    const setMessages: DeferredChatHelpers<UI_MESSAGE>["setMessages"] = (messages) => {
      const chat = session.chat;
      const previous = chat ? chat.messages : session.messages;
      const next = typeof messages === "function" ? messages(previous) : messages;
      if (chat) {
        chat.messages = next;
        return;
      }
      session.messages = next;
      publish();
    };

    const sendMessage: DeferredChatHelpers<UI_MESSAGE>["sendMessage"] = async (...args) =>
      (session.chat ?? await loadChat()).sendMessage(...args);

    const resumeStream: DeferredChatHelpers<UI_MESSAGE>["resumeStream"] = async (...args) => {
      let chat = session.chat;
      if (!chat) {
        try {
          chat = await loadChat();
        } catch {
          return;
        }
      }
      if (!session.closed) await chat.resumeStream(...args);
    };

    const stop: DeferredChatHelpers<UI_MESSAGE>["stop"] = async () => {
      if (session.chat) {
        await session.chat.stop();
        return;
      }
      if (!session.isLoading) return;
      const chat = await session.load().catch(() => undefined);
      await chat?.stop();
    };

    const clearError: DeferredChatHelpers<UI_MESSAGE>["clearError"] = () => {
      if (session.chat) {
        session.chat.clearError();
        return;
      }
      session.loadError = undefined;
      publish();
    };

    return { publish, setMessages, sendMessage, resumeStream, stop, clearError };
  }, [session]);

  useEffect(() => {
    let listening = true;
    const publish = () => {
      if (listening) actions.publish();
    };
    let unsubscribes: Array<() => void> = [];
    const stopListening = session.onChat((chat) => {
      unsubscribes = [
        chat["~registerMessagesCallback"](publish, 50),
        chat["~registerStatusCallback"](publish),
        chat["~registerErrorCallback"](publish),
      ];
      publish();
    });
    return () => {
      listening = false;
      stopListening();
      unsubscribes.forEach((unsubscribe) => unsubscribe());
    };
  }, [actions, session]);

  useEffect(() => {
    session.closed = false;
    return () => {
      session.closed = true;
      void session.chat?.stop();
    };
  }, [session]);

  return {
    messages: current.messages,
    status: current.status,
    error: current.error,
    setMessages: actions.setMessages,
    sendMessage: actions.sendMessage,
    resumeStream: actions.resumeStream,
    stop: actions.stop,
    clearError: actions.clearError,
  };
}
