import { readUIMessageStream, simulateReadableStream, type UIMessage, type UIMessageChunk } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { ReplyReader } from "./replyReader";

const metadata = { usage: { totalTokens: 3 } };

const everyKindOfChunk = (): UIMessageChunk[] => [
  { type: "start", messageId: "assistant-1", messageMetadata: { run: { startedAt: 1 } } },
  { type: "start-step" },
  { type: "reasoning-start", id: "reasoning-1" },
  { type: "reasoning-delta", id: "reasoning-1", delta: "Think" },
  { type: "reasoning-delta", id: "reasoning-1", delta: "ing", providerMetadata: { test: { signature: "a" } } },
  { type: "reasoning-end", id: "reasoning-1" },
  { type: "tool-input-start", toolCallId: "call-1", toolName: "bash" },
  { type: "tool-input-delta", toolCallId: "call-1", inputTextDelta: "{\"command\":\"ls" },
  { type: "tool-input-delta", toolCallId: "call-1", inputTextDelta: " -la\"}" },
  { type: "tool-input-available", toolCallId: "call-1", toolName: "bash", input: { command: "ls -la" } },
  { type: "tool-output-available", toolCallId: "call-1", output: { text: "a" }, preliminary: true },
  { type: "tool-output-available", toolCallId: "call-1", output: { text: "a b" } },
  { type: "tool-input-start", toolCallId: "call-2", toolName: "search", dynamic: true },
  { type: "tool-input-available", toolCallId: "call-2", toolName: "search", dynamic: true, input: { query: "x" } },
  { type: "tool-approval-request", toolCallId: "call-2", approvalId: "approval-2" },
  { type: "tool-approval-response", approvalId: "approval-2", approved: true },
  { type: "tool-output-error", toolCallId: "call-2", errorText: "No network" },
  { type: "tool-input-available", toolCallId: "call-3", toolName: "write", input: {} },
  { type: "tool-approval-request", toolCallId: "call-3", approvalId: "approval-3" },
  { type: "tool-output-denied", toolCallId: "call-3" },
  { type: "finish-step" },
  { type: "start-step" },
  { type: "data-progress", id: "progress-1", data: { done: 1 } },
  { type: "data-progress", id: "progress-1", data: { done: 2 } },
  { type: "source-url", sourceId: "source-1", url: "https://example.com" },
  { type: "file", mediaType: "image/png", url: "https://example.com/a.png" },
  { type: "text-start", id: "text-1" },
  { type: "text-delta", id: "text-1", delta: "Dropped" },
  { type: "reset-step" },
  { type: "text-start", id: "text-1" },
  { type: "text-delta", id: "text-1", delta: "Do" },
  { type: "text-delta", id: "text-1", delta: "ne" },
  { type: "text-end", id: "text-1" },
  { type: "message-metadata", messageMetadata: metadata },
  { type: "finish", messageMetadata: { run: { completedAt: 2 } } },
];

const read = async (chunks: UIMessageChunk[], messageId = "") => {
  const copies: UIMessage[] = [];
  const reader = new ReplyReader({
    messageId,
    open: () => simulateReadableStream({ chunks, chunkDelayInMs: null, initialDelayInMs: null }),
    onChange: () => copies.push(reader.copyMessage()),
  });
  await reader.resumeStream();
  return { copies, reader };
};

const readWithDeepCopies = async (chunks: UIMessageChunk[], message?: UIMessage) => {
  const copies: UIMessage[] = [];
  const stream = simulateReadableStream({ chunks, chunkDelayInMs: null, initialDelayInMs: null });
  for await (const copy of readUIMessageStream({ stream, message, terminateOnError: true })) copies.push(copy);
  return copies;
};

describe("ReplyReader", () => {
  it("copies the same message as the SDK after every kind of chunk, and later chunks never change a copy", async () => {
    const { copies, reader } = await read(everyKindOfChunk());

    expect(reader.error).toBeUndefined();
    expect(copies.length).toBeGreaterThan(25);
    expect(copies).toStrictEqual(await readWithDeepCopies(everyKindOfChunk()));
  });

  it("gives every message and part a new identity in every copy", async () => {
    const { copies } = await read(everyKindOfChunk());

    const objects = copies.flatMap((copy) => [copy, copy.parts, ...copy.parts]);
    expect(new Set(objects).size).toBe(objects.length);
  });

  it("starts over when the stream names a different message", async () => {
    const chunks: UIMessageChunk[] = [
      { type: "text-start", id: "text-1" },
      { type: "text-delta", id: "text-1", delta: "Old" },
      { type: "start", messageId: "assistant-2" },
      { type: "text-start", id: "text-2" },
      { type: "text-delta", id: "text-2", delta: "New" },
    ];
    const { copies } = await read(chunks, "assistant-1");

    expect(copies).toEqual(await readWithDeepCopies(chunks, { id: "assistant-1", role: "assistant", parts: [] }));
    expect(copies.at(-1)).toMatchObject({ id: "assistant-2", parts: [{ text: "New" }] });
  });
});
