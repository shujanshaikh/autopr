import { readUIMessageStream, simulateReadableStream, type UIMessage, type UIMessageChunk } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { everyKindOfChunk } from "../testing/replyChunks";
import { ReplyReader } from "./replyReader";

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
