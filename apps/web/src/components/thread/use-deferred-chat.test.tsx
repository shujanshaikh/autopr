// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { loadChatRuntime, loadedChatRuntime } from "#/lib/chat-runtime-loader";
import { useDeferredChat } from "./use-deferred-chat";

afterEach(cleanup);

const user = (id: string, text: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", text }] });

function chunkStream(...chunks: UIMessageChunk[]) {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function replyTransport(text: string) {
  return {
    sendMessages: vi.fn(async () => chunkStream(
      { type: "start", messageId: "a1" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: text },
      { type: "text-end", id: "t1" },
      { type: "finish" },
    )),
    reconnectToStream: vi.fn(async () => null),
  } satisfies ChatTransport<UIMessage>;
}

const textOf = (message: UIMessage | undefined) =>
  message?.parts.map((part) => (part.type === "text" ? part.text : "")).join("");

describe("useDeferredChat", () => {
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
