import type { UIMessageChunk } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { batchDeltas } from "#/trigger/streams";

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

  it("never joins a delta that carries provider metadata", async () => {
    const signed = { type: "reasoning-delta", id: "r1", delta: "", providerMetadata: { anthropic: { signature: "sig" } } } as const;
    expect(await batched([
      { type: "reasoning-delta", id: "r1", delta: "a" },
      signed,
      { type: "reasoning-delta", id: "r1", delta: "b" },
    ])).toEqual([
      { type: "reasoning-delta", id: "r1", delta: "a" },
      signed,
      { type: "reasoning-delta", id: "r1", delta: "b" },
    ]);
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
