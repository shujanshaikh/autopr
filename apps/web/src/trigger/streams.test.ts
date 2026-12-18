import type { UIMessageChunk } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { batchDeltas, stripReasoningMetadata } from "#/trigger/streams";

async function batched(chunks: UIMessageChunk[], windowMs = 1_000) {
  const source = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  const received: UIMessageChunk[] = [];
  await source.pipeThrough(batchDeltas(windowMs)).pipeTo(new WritableStream({ write: (chunk) => { received.push(chunk); } }));
  return received;
}

describe("batchDeltas", () => {
  it("joins consecutive deltas of one part and keeps every other chunk in order", async () => {
    expect(await batched([
      { type: "reasoning-start", id: "r1" },
      { type: "reasoning-delta", id: "r1", delta: "Think" },
      { type: "reasoning-delta", id: "r1", delta: "ing" },
      { type: "reasoning-end", id: "r1" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "Hel" },
      { type: "text-delta", id: "t1", delta: "lo" },
      { type: "text-delta", id: "t2", delta: "!" },
      { type: "tool-input-start", toolCallId: "call-1", toolName: "bash" },
      { type: "tool-input-delta", toolCallId: "call-1", inputTextDelta: "{\"command\":" },
      { type: "tool-input-delta", toolCallId: "call-1", inputTextDelta: "\"ls\"}" },
      { type: "tool-input-available", toolCallId: "call-1", toolName: "bash", input: { command: "ls" } },
    ])).toEqual([
      { type: "reasoning-start", id: "r1" },
      { type: "reasoning-delta", id: "r1", delta: "Thinking" },
      { type: "reasoning-end", id: "r1" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "Hello" },
      { type: "text-delta", id: "t2", delta: "!" },
      { type: "tool-input-start", toolCallId: "call-1", toolName: "bash" },
      { type: "tool-input-delta", toolCallId: "call-1", inputTextDelta: "{\"command\":\"ls\"}" },
      { type: "tool-input-available", toolCallId: "call-1", toolName: "bash", input: { command: "ls" } },
    ]);
  });

  it("strips dead reasoning provider metadata so reasoning deltas coalesce properly", async () => {
    expect(await batched([
      { type: "reasoning-start", id: "rs_1:0", providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: null } } },
      { type: "reasoning-delta", id: "rs_1:0", delta: "Check", providerMetadata: { openai: { itemId: "rs_1" } } },
      { type: "reasoning-delta", id: "rs_1:0", delta: "ing ", providerMetadata: { openai: { itemId: "rs_1" } } },
      { type: "reasoning-delta", id: "rs_1:0", delta: "", providerMetadata: { anthropic: { signature: "sig" } } },
      { type: "reasoning-delta", id: "rs_1:0", delta: "code.", providerMetadata: { openai: { itemId: "rs_1" } } },
      { type: "reasoning-end", id: "rs_1:0", providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: "enc_blob" } } },
    ])).toEqual([
      { type: "reasoning-start", id: "rs_1:0" },
      { type: "reasoning-delta", id: "rs_1:0", delta: "Checking code." },
      { type: "reasoning-end", id: "rs_1:0" },
    ]);
  });

  it("never joins a text delta that carries provider metadata and preserves text metadata", async () => {
    const annotated = { type: "text-delta", id: "t1", delta: "", providerMetadata: { openai: { phase: "commentary" } } } as const;
    expect(await batched([
      { type: "text-start", id: "t1", providerMetadata: { openai: { itemId: "msg_1", phase: "commentary" } } },
      { type: "text-delta", id: "t1", delta: "a" },
      annotated,
      { type: "text-delta", id: "t1", delta: "b" },
      { type: "text-end", id: "t1", providerMetadata: { openai: { itemId: "msg_1", phase: "commentary" } } },
    ])).toEqual([
      { type: "text-start", id: "t1", providerMetadata: { openai: { itemId: "msg_1", phase: "commentary" } } },
      { type: "text-delta", id: "t1", delta: "a" },
      annotated,
      { type: "text-delta", id: "t1", delta: "b" },
      { type: "text-end", id: "t1", providerMetadata: { openai: { itemId: "msg_1", phase: "commentary" } } },
    ]);
  });

  it("drops empty reasoning deltas and strips redacted thinking metadata", () => {
    expect(stripReasoningMetadata({
      type: "reasoning-start",
      id: "0",
      providerMetadata: { anthropic: { redactedData: "redacted_blob" } },
    })).toEqual({ type: "reasoning-start", id: "0" });
    expect(stripReasoningMetadata({
      type: "reasoning-delta",
      id: "0",
      delta: "",
      providerMetadata: { anthropic: { signature: "sig" } },
    })).toBeUndefined();
    const textEnd: UIMessageChunk = {
      type: "text-end",
      id: "t1",
      providerMetadata: { openai: { phase: "final_answer" } },
    };
    expect(stripReasoningMetadata(textEnd)).toBe(textEnd);
  });

  it("sends a held delta once the window passes, without waiting for the next chunk", async () => {
    const received: UIMessageChunk[] = [];
    let source!: ReadableStreamDefaultController<UIMessageChunk>;
    const reading = new ReadableStream<UIMessageChunk>({ start: (controller) => { source = controller; } })
      .pipeThrough(batchDeltas(20))
      .pipeTo(new WritableStream({ write: (chunk) => { received.push(chunk); } }));

    source.enqueue({ type: "text-delta", id: "t1", delta: "Hel" });
    source.enqueue({ type: "text-delta", id: "t1", delta: "lo" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(received).toEqual([{ type: "text-delta", id: "t1", delta: "Hello" }]);

    source.enqueue({ type: "text-delta", id: "t1", delta: " there" });
    source.close();
    await reading;
    expect(received).toEqual([
      { type: "text-delta", id: "t1", delta: "Hello" },
      { type: "text-delta", id: "t1", delta: " there" },
    ]);
  });
});
