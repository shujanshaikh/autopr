import { createUIMessageStreamResponse, type UIMessage, type UIMessageChunk } from "ai";
import { describe, expect, it, vi } from "vite-plus/test";

import { consumeAgentRunStream } from "./agentStream";

function chunkResponse(...chunks: UIMessageChunk[]) {
  return createUIMessageStreamResponse({
    stream: new ReadableStream<UIMessageChunk>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
  });
}

describe("consumeAgentRunStream", () => {
  it("resumes from the next indexed chunk after a stream closes", async () => {
    const fetchAuthenticated = vi.fn()
      .mockResolvedValueOnce(chunkResponse({ type: "start", messageId: "assistant-1" }))
      .mockResolvedValueOnce(chunkResponse({ type: "finish" }));
    const statuses: string[] = [];

    await consumeAgentRunStream({
      streamPath: "/agent/run-1/stream",
      fetchAuthenticated,
      signal: new AbortController().signal,
      onMessage: () => undefined,
      onStatus: (status) => statuses.push(status),
    });

    expect(fetchAuthenticated).toHaveBeenCalledTimes(2);
    expect(fetchAuthenticated.mock.calls[0]?.[0]).toContain("startIndex=0");
    expect(fetchAuthenticated.mock.calls[1]?.[0]).toContain("startIndex=1");
    expect(statuses).toContain("streaming");
  });

  it("continues a stream that omits start by using the canonical assistant message", async () => {
    const fetchAuthenticated = vi.fn()
      .mockResolvedValueOnce(chunkResponse(
        { type: "text-start", id: "text-1" },
        { type: "text-delta", id: "text-1", delta: "Smooth" },
      ))
      .mockResolvedValueOnce(chunkResponse(
        { type: "text-end", id: "text-1" },
        { type: "finish" },
      ));
    const messages: UIMessage[] = [];

    const result = await consumeAgentRunStream({
      streamPath: "/agent/run-without-start/stream",
      fetchAuthenticated,
      signal: new AbortController().signal,
      initialMessage: { id: "assistant-canonical", role: "assistant", parts: [] },
      onMessage: (message) => messages.push(message),
      onStatus: () => undefined,
    });

    expect(result?.id).toBe("assistant-canonical");
    expect(messages.at(-1)?.parts).toEqual([
      { type: "text", text: "Smooth", state: "done", providerMetadata: undefined },
    ]);
  });
});
