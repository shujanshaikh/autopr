import { createUIMessageStreamResponse, type UIMessageChunk } from "ai";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { TriggerChatTransport } from "./trigger-chat-transport";

/** The URL a stubbed `fetch` was called with. */
const urlOf = (input: RequestInfo | URL | undefined) => input instanceof Request ? input.url : input?.toString();

afterEach(() => {
  vi.restoreAllMocks();
});

function chunkResponse(...chunks: UIMessageChunk[]) {
  return createUIMessageStreamResponse({
    stream: new ReadableStream<UIMessageChunk>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    }),
  });
}

function hangingChunkResponse(chunk: UIMessageChunk) {
  return createUIMessageStreamResponse({
    stream: new ReadableStream<UIMessageChunk>({
      start(controller) {
        controller.enqueue(chunk);
      },
    }),
  });
}

async function collect(stream: ReadableStream<UIMessageChunk>) {
  const chunks: UIMessageChunk[] = [];
  const reader = stream.getReader();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        return chunks;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

describe("TriggerChatTransport", () => {
  it("returns from the start request and reads all output from the Trigger.dev run stream", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 202,
          headers: { "x-trigger-run-id": "run_123" },
        }),
      )
      .mockResolvedValueOnce(chunkResponse({ type: "finish" }));
    const onChatSendMessage = vi.fn();
    const transport = new TriggerChatTransport({
      api: "http://localhost/api/agent",
      fetch: fetchMock,
      onChatSendMessage,
    });

    const stream = await transport.sendMessages({
      chatId: "chat_123",
      messages: [{ id: "message_123", role: "user", parts: [{ type: "text", text: "hi" }] }],
      trigger: "submit-message",
    });

    await expect(collect(stream)).resolves.toEqual([{ type: "finish" }]);
    expect(onChatSendMessage).toHaveBeenCalledTimes(1);
    expect(urlOf(fetchMock.mock.calls[1]?.[0])).toBe("http://localhost/api/agent/run_123/stream?startIndex=0");
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ method: "GET" });
  });

  it("completes when finish arrives before the realtime response closes", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, {
        status: 202,
        headers: { "x-trigger-run-id": "run_hanging_response" },
      }))
      .mockResolvedValueOnce(hangingChunkResponse({ type: "finish" }));
    const onChatEnd = vi.fn();
    const transport = new TriggerChatTransport({
      api: "http://localhost/api/agent",
      fetch: fetchMock,
      onChatEnd,
    });

    const stream = await transport.sendMessages({
      chatId: "chat_hanging_response",
      messages: [{ id: "message_hanging", role: "user", parts: [{ type: "text", text: "hi" }] }],
      trigger: "submit-message",
    });

    await expect(collect(stream)).resolves.toEqual([{ type: "finish" }]);
    expect(onChatEnd).toHaveBeenCalledOnce();
  });

  it("reconnects from the next chunk index when a realtime request closes", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, {
        status: 202,
        headers: { "x-trigger-run-id": "run_456" },
      }))
      .mockResolvedValueOnce(chunkResponse({ type: "start", messageId: "assistant_1" }))
      .mockResolvedValueOnce(chunkResponse({ type: "finish" }));
    const transport = new TriggerChatTransport({
      api: "http://localhost/api/agent",
      fetch: fetchMock,
    });

    const stream = await transport.sendMessages({
      chatId: "chat_456",
      messages: [{ id: "message_456", role: "user", parts: [{ type: "text", text: "hi" }] }],
      trigger: "submit-message",
    });

    await expect(collect(stream)).resolves.toEqual([
      { type: "start", messageId: "assistant_1" },
      { type: "finish" },
    ]);
    expect(urlOf(fetchMock.mock.calls[2]?.[0])).toContain("startIndex=1");
  });

  it("reads a run stream when ReadableStream is not async iterable", async () => {
    const asyncIteratorDescriptor = Object.getOwnPropertyDescriptor(
      ReadableStream.prototype,
      Symbol.asyncIterator,
    );
    Object.defineProperty(ReadableStream.prototype, Symbol.asyncIterator, {
      configurable: true,
      value: undefined,
    });

    try {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(null, {
            status: 202,
            headers: { "x-trigger-run-id": "run_webkit" },
          }),
        )
        .mockResolvedValueOnce(chunkResponse({ type: "finish" }));
      const transport = new TriggerChatTransport({
        api: "http://localhost/api/agent",
        fetch: fetchMock,
      });

      const stream = await transport.sendMessages({
        chatId: "chat_webkit",
        messages: [
          {
            id: "message_webkit",
            role: "user",
            parts: [{ type: "text", text: "hi" }],
          },
        ],
        trigger: "submit-message",
      });

      await expect(collect(stream)).resolves.toEqual([{ type: "finish" }]);
    } finally {
      if (asyncIteratorDescriptor) {
        Object.defineProperty(
          ReadableStream.prototype,
          Symbol.asyncIterator,
          asyncIteratorDescriptor,
        );
      } else {
        delete (ReadableStream.prototype as Partial<AsyncIterable<unknown>>)[
          Symbol.asyncIterator
        ];
      }
    }
  });

  it("retries a transient network failure without losing the run", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 202,
          headers: { "x-trigger-run-id": "run_network_retry" },
        }),
      )
      .mockRejectedValueOnce(new TypeError("network disconnected"))
      .mockResolvedValueOnce(chunkResponse({ type: "finish" }));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const transport = new TriggerChatTransport({
      api: "http://localhost/api/agent",
      fetch: fetchMock,
      reconnectDelayInMs: 0,
    });

    const stream = await transport.sendMessages({
      chatId: "chat_network_retry",
      messages: [
        {
          id: "message_network_retry",
          role: "user",
          parts: [{ type: "text", text: "hi" }],
        },
      ],
      trigger: "submit-message",
    });

    await expect(collect(stream)).resolves.toEqual([{ type: "finish" }]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retries transient HTTP failures", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 202,
          headers: { "x-trigger-run-id": "run_http_retry" },
        }),
      )
      .mockResolvedValueOnce(new Response("temporarily unavailable", { status: 503 }))
      .mockResolvedValueOnce(chunkResponse({ type: "finish" }));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const transport = new TriggerChatTransport({
      api: "http://localhost/api/agent",
      fetch: fetchMock,
      reconnectDelayInMs: 0,
    });

    const stream = await transport.sendMessages({
      chatId: "chat_http_retry",
      messages: [
        {
          id: "message_http_retry",
          role: "user",
          parts: [{ type: "text", text: "hi" }],
        },
      ],
      trigger: "submit-message",
    });

    await expect(collect(stream)).resolves.toEqual([{ type: "finish" }]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps an active durable run attached through repeated transient failures", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 202,
          headers: { "x-trigger-run-id": "run_long_outage" },
        }),
      )
      .mockRejectedValueOnce(new TypeError("network disconnected"))
      .mockResolvedValueOnce(new Response("downstream unavailable", { status: 503 }))
      .mockRejectedValueOnce(new TypeError("network disconnected again"))
      .mockResolvedValueOnce(new Response("downstream unavailable", { status: 503 }))
      .mockResolvedValueOnce(chunkResponse({ type: "finish" }));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const transport = new TriggerChatTransport({
      api: "http://localhost/api/agent",
      fetch: fetchMock,
      reconnectDelayInMs: 0,
    });

    const stream = await transport.sendMessages({
      chatId: "chat_long_outage",
      messages: [
        {
          id: "message_long_outage",
          role: "user",
          parts: [{ type: "text", text: "hi" }],
        },
      ],
      trigger: "submit-message",
    });

    await expect(collect(stream)).resolves.toEqual([{ type: "finish" }]);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it("backs off repeated empty reads without abandoning the durable run", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, {
        status: 202,
        headers: { "x-trigger-run-id": "run_empty_reads" },
      }))
      .mockResolvedValueOnce(chunkResponse())
      .mockResolvedValueOnce(chunkResponse())
      .mockResolvedValueOnce(chunkResponse({ type: "finish" }));
    const transport = new TriggerChatTransport({
      api: "http://localhost/api/agent",
      fetch: fetchMock,
      reconnectDelayInMs: 250,
    });

    try {
      const stream = await transport.sendMessages({
        chatId: "chat_empty_reads",
        messages: [{ id: "message_empty_reads", role: "user", parts: [{ type: "text", text: "hi" }] }],
        trigger: "submit-message",
      });
      const collected = collect(stream);
      await vi.runAllTimersAsync();

      await expect(collected).resolves.toEqual([{ type: "finish" }]);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry permanent HTTP failures", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 202,
          headers: { "x-trigger-run-id": "run_unauthorized" },
        }),
      )
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    const transport = new TriggerChatTransport({
      api: "http://localhost/api/agent",
      fetch: fetchMock,
      reconnectDelayInMs: 0,
    });

    const stream = await transport.sendMessages({
      chatId: "chat_unauthorized",
      messages: [
        {
          id: "message_unauthorized",
          role: "user",
          parts: [{ type: "text", text: "hi" }],
        },
      ],
      trigger: "submit-message",
    });

    await expect(collect(stream)).rejects.toThrow(
      "Failed to reconnect to agent: 401 unauthorized",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("starts a run on a relative app route with the caller's content type", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 202, headers: { "x-trigger-run-id": "run_relative" } }))
      .mockResolvedValueOnce(chunkResponse({ type: "finish" }));
    const transport = new TriggerChatTransport({
      api: "/api/project/p1/thread/t1/agent",
      fetch: fetchMock,
      prepareSendMessagesRequest: () => ({ body: { hello: true }, headers: { "content-type": "application/json" } }),
    });

    const stream = await transport.sendMessages({
      chatId: "chat_relative",
      messages: [{ id: "message_relative", role: "user", parts: [{ type: "text", text: "hi" }] }],
      trigger: "submit-message",
    });

    await expect(collect(stream)).resolves.toEqual([{ type: "finish" }]);
    expect(urlOf(fetchMock.mock.calls[0]?.[0])).toBe("http://localhost/api/project/p1/thread/t1/agent");
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("content-type")).toBe("application/json");
    expect(urlOf(fetchMock.mock.calls[1]?.[0])).toBe("http://localhost/api/project/p1/thread/t1/agent/run_relative/stream?startIndex=0");
  });
});
