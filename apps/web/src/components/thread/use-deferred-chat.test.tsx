// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { loadChatRuntime, loadedChatRuntime } from "#/lib/chat-runtime-loader";
import { useDeferredChat } from "./use-deferred-chat";

afterEach(cleanup);

const user = (id: string, text: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", text }] });
const assistant = (id: string, text: string): UIMessage => ({ id, role: "assistant", parts: [{ type: "text", text }] });

function chunkStream(...chunks: UIMessageChunk[]) {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function replyTransport(text: string, resumedText?: string) {
  return {
    sendMessages: vi.fn<ChatTransport<UIMessage>["sendMessages"]>(async () => chunkStream(
      { type: "start", messageId: "a1" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: text },
      { type: "text-end", id: "t1" },
      { type: "finish" },
    )),
    reconnectToStream: vi.fn<ChatTransport<UIMessage>["reconnectToStream"]>(async () => resumedText === undefined ? null : chunkStream(
      { type: "start", messageId: "a1" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: resumedText },
      { type: "text-end", id: "t1" },
      { type: "finish" },
    )),
  } satisfies ChatTransport<UIMessage>;
}

const textOf = (message: UIMessage | undefined) =>
  message?.parts.map((part) => (part.type === "text" ? part.text : "")).join("");

async function importFreshDeferredChat(onRuntimeLoad?: () => Promise<void> | void) {
  vi.resetModules();
  const runtimeLoads = vi.fn();
  vi.doMock("#/lib/chat-runtime", async () => {
    runtimeLoads();
    await onRuntimeLoad?.();
    return vi.importActual<typeof import("#/lib/chat-runtime")>("#/lib/chat-runtime");
  });
  const loader = await import("#/lib/chat-runtime-loader");
  const mod = await import("./use-deferred-chat");
  return {
    runtimeLoads,
    loadedChatRuntime: loader.loadedChatRuntime,
    useDeferredChat: mod.useDeferredChat,
    cleanup: () => {
      vi.doUnmock("#/lib/chat-runtime");
    },
  };
}

describe("useDeferredChat", () => {
  it("does not load the chat runtime for an idle thread across reads, local edits, stop, and thread switches", async () => {
    const fresh = await importFreshDeferredChat();
    try {
      const transport = replyTransport("unused");
      const { result, rerender } = renderHook(
        ({ id, messages }: { id: string; messages: UIMessage[] }) =>
          fresh.useDeferredChat({ id, messages, transport }),
        { initialProps: { id: "thread-idle-1", messages: [user("u1", "first")] } },
      );

      await act(async () => {});
      expect(fresh.runtimeLoads).not.toHaveBeenCalled();
      expect(fresh.loadedChatRuntime()).toBeUndefined();
      expect(result.current.status).toBe("ready");
      expect(result.current.messages.map((message) => message.id)).toEqual(["u1"]);

      act(() => result.current.setMessages((messages) => [...messages, user("u2", "second")]));
      act(() => result.current.clearError());
      await act(() => result.current.stop());
      rerender({ id: "thread-idle-2", messages: [user("u3", "third")] });
      await act(async () => {});

      expect(fresh.runtimeLoads).not.toHaveBeenCalled();
      expect(fresh.loadedChatRuntime()).toBeUndefined();
      expect(result.current.messages.map((message) => message.id)).toEqual(["u3"]);
    } finally {
      fresh.cleanup();
    }
  });

  it("loads the chat runtime lazily on sendMessage and preserves prior setMessages edits", async () => {
    const fresh = await importFreshDeferredChat();
    try {
      const transport = replyTransport("hello back");
      const { result } = renderHook(() =>
        fresh.useDeferredChat<UIMessage>({ id: "thread-send-lazy", messages: [user("u1", "first")], transport }));

      await act(async () => {});
      expect(fresh.runtimeLoads).not.toHaveBeenCalled();

      act(() => result.current.setMessages((messages) => [...messages, user("u2", "second")]));
      expect(fresh.runtimeLoads).not.toHaveBeenCalled();
      expect(result.current.messages.map((message) => message.id)).toEqual(["u1", "u2"]);

      await act(() => result.current.sendMessage({ text: "third" }));
      await waitFor(() => expect(result.current.status).toBe("ready"));

      expect(fresh.runtimeLoads).toHaveBeenCalledOnce();
      expect(fresh.loadedChatRuntime()).toBeDefined();
      expect(transport.sendMessages).toHaveBeenCalledOnce();
      const sentMessages = transport.sendMessages.mock.calls[0]?.[0]?.messages ?? [];
      expect(sentMessages.map((message) => textOf(message))).toEqual(["first", "second", "third"]);
      expect(result.current.messages.map((message) => textOf(message))).toEqual(["first", "second", "third", "hello back"]);
    } finally {
      fresh.cleanup();
    }
  });

  it("loads the chat runtime lazily on resumeStream, preserves prior setMessages edits, and streams the reply", async () => {
    const fresh = await importFreshDeferredChat();
    try {
      const transport = replyTransport("unused", "resumed reply");
      const { result } = renderHook(() =>
        fresh.useDeferredChat<UIMessage>({
          id: "thread-resume-lazy",
          messages: [user("u1", "first"), assistant("a1", "stale")],
          transport,
        }));

      await act(async () => {});
      expect(fresh.runtimeLoads).not.toHaveBeenCalled();

      act(() =>
        result.current.setMessages((messages) =>
          messages.map((message) => (message.id === "a1" ? { ...message, parts: [] } : message))));
      expect(fresh.runtimeLoads).not.toHaveBeenCalled();

      await act(() => result.current.resumeStream());
      await waitFor(() => expect(result.current.status).toBe("ready"));

      expect(fresh.runtimeLoads).toHaveBeenCalledOnce();
      expect(transport.reconnectToStream).toHaveBeenCalledOnce();
      expect(result.current.messages.map((message) => message.id)).toEqual(["u1", "a1"]);
      expect(textOf(result.current.messages[1])).toBe("resumed reply");
    } finally {
      fresh.cleanup();
    }
  });

  it("aborts an active resumeStream when stop is called while the chat runtime is loading", async () => {
    let releaseLoad = () => {};
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    const fresh = await importFreshDeferredChat(() => loadGate);
    try {
      let aborted = false;
      const transport = {
        sendMessages: vi.fn(async () => chunkStream()),
        reconnectToStream: vi.fn(async ({ abortSignal }: { abortSignal?: AbortSignal }) => {
          if (abortSignal?.aborted) {
            aborted = true;
            return null;
          }
          return new ReadableStream<UIMessageChunk>({
            start(controller) {
              abortSignal?.addEventListener("abort", () => {
                aborted = true;
                controller.error(new DOMException("Aborted", "AbortError"));
              });
            },
          });
        }),
      } satisfies ChatTransport<UIMessage>;
      const { result } = renderHook(() =>
        fresh.useDeferredChat<UIMessage>({ id: "thread-stop-inflight", messages: [user("u1", "first")], transport }));

      const resumed = result.current.resumeStream();
      const stopped = result.current.stop();
      releaseLoad();
      await act(async () => {
        await Promise.all([resumed, stopped]);
      });

      expect(fresh.runtimeLoads).toHaveBeenCalledOnce();
      expect(transport.reconnectToStream).toHaveBeenCalledOnce();
      expect(aborted).toBe(true);
    } finally {
      fresh.cleanup();
    }
  });

  it("shows the initial messages and keeps local edits until the chat runtime loads", async () => {
    expect(loadedChatRuntime()).toBeUndefined();
    const transport = replyTransport("hello");
    const { result } = renderHook(() =>
      useDeferredChat({ id: "thread-1", messages: [user("u1", "first")], transport }));

    expect(result.current.status).toBe("ready");
    expect(result.current.messages.map((message) => message.id)).toEqual(["u1"]);

    act(() => result.current.setMessages((messages) => [...messages, user("u2", "second")]));
    expect(result.current.messages.map((message) => message.id)).toEqual(["u1", "u2"]);

    await act(() => loadChatRuntime());
    expect(loadedChatRuntime()).toBeDefined();
    expect(result.current.messages.map((message) => message.id)).toEqual(["u1", "u2"]);
  });

  it("sends a message queued before the runtime is ready and streams the reply", async () => {
    const transport = replyTransport("hello back");
    const { result } = renderHook(() => useDeferredChat<UIMessage>({ id: "thread-2", messages: [], transport }));

    await act(() => result.current.sendMessage({ text: "hi" }));

    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(transport.sendMessages).toHaveBeenCalledOnce();
    expect(result.current.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(textOf(result.current.messages[1])).toBe("hello back");
  });

  it("still sends a message queued before the runtime loads when the chat unmounts first", async () => {
    vi.resetModules();
    const { useDeferredChat: useFreshDeferredChat } = await import("./use-deferred-chat");
    const transport = replyTransport("unused");
    const { result, unmount } = renderHook(() =>
      useFreshDeferredChat<UIMessage>({ id: "thread-5", messages: [], transport }));

    const sent = result.current.sendMessage({ text: "first prompt" });
    unmount();
    await sent;

    expect(transport.sendMessages).toHaveBeenCalledOnce();
  });

  it("rejects a message queued before the runtime loads when the runtime fails to download", async () => {
    vi.resetModules();
    vi.doMock("#/lib/chat-runtime", () => {
      throw new Error("Failed to fetch dynamically imported module");
    });
    try {
      const { useDeferredChat: useFreshDeferredChat } = await import("./use-deferred-chat");
      const transport = replyTransport("unused");
      const onError = vi.fn();
      const { result } = renderHook(() =>
        useFreshDeferredChat<UIMessage>({ id: "thread-6", messages: [], transport, onError }));

      await act(() => expect(result.current.sendMessage({ text: "first prompt" })).rejects.toThrow());

      expect(transport.sendMessages).not.toHaveBeenCalled();
      expect(result.current.status).toBe("error");
      expect(onError).toHaveBeenCalled();
    } finally {
      vi.doUnmock("#/lib/chat-runtime");
    }
  });

  it("drops a throttled message update that is still pending when the chat unmounts", async () => {
    await loadChatRuntime();
    vi.useFakeTimers();
    try {
      const { result, unmount } = renderHook(() =>
        useDeferredChat<UIMessage>({ id: "thread-7", messages: [], transport: replyTransport("unused") }));
      act(() => {
        result.current.setMessages([user("u1", "one")]);
        result.current.setMessages([user("u1", "one"), user("u2", "two")]);
      });
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      unmount();

      vi.stubGlobal("window", undefined);
      expect(() => vi.runAllTimers()).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("starts a fresh chat when the thread changes", async () => {
    const transport = replyTransport("unused");
    const { result, rerender } = renderHook(
      ({ id, messages }: { id: string; messages: UIMessage[] }) => useDeferredChat({ id, messages, transport }),
      { initialProps: { id: "thread-3", messages: [user("u1", "one")] } },
    );
    expect(result.current.messages.map((message) => message.id)).toEqual(["u1"]);

    rerender({ id: "thread-4", messages: [user("u9", "nine")] });
    expect(result.current.messages.map((message) => message.id)).toEqual(["u9"]);
  });
});
