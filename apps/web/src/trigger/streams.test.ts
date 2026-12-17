import type { UIMessageChunk } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { batchDeltas, deferToolOutputs } from "#/trigger/streams";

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

async function deferred(chunks: UIMessageChunk[], target = { threadId: "thread-1", messageId: "message-1" }) {
  const source = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  const received: UIMessageChunk[] = [];
  await source.pipeThrough(deferToolOutputs(target)).pipeTo(new WritableStream({ write: (chunk) => { received.push(chunk); } }));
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

describe("deferToolOutputs", () => {
  const longOutput = "x".repeat(2_000);

  it("replaces large successful machine tool outputs with a deferred stub without mutating source chunks", async () => {
    const chunks: UIMessageChunk[] = [
      { type: "tool-input-start", toolCallId: "call-read", toolName: "read" },
      { type: "tool-input-available", toolCallId: "call-read", toolName: "read", input: { path: "src/app.ts" } },
      { type: "tool-output-available", toolCallId: "call-read", output: { ok: true, text: longOutput } },
      { type: "tool-input-available", toolCallId: "call-bash", toolName: "bash", input: { command: "pnpm test" }, dynamic: true },
      { type: "tool-output-available", toolCallId: "call-bash", output: { ok: true, text: longOutput }, dynamic: true },
    ];

    const streamed = await deferred(chunks);

    expect(streamed).toEqual([
      chunks[0],
      chunks[1],
      {
        type: "tool-output-available",
        toolCallId: "call-read",
        output: { ok: true, text: "", deferredContent: { threadId: "thread-1", messageId: "message-1", toolCallId: "call-read" } },
      },
      chunks[3],
      {
        type: "tool-output-available",
        toolCallId: "call-bash",
        dynamic: true,
        output: { ok: true, text: "", deferredContent: { threadId: "thread-1", messageId: "message-1", toolCallId: "call-bash" } },
      },
    ]);
    expect(chunks[2]).toEqual({ type: "tool-output-available", toolCallId: "call-read", output: { ok: true, text: longOutput } });
    expect(chunks[4]).toEqual({ type: "tool-output-available", toolCallId: "call-bash", output: { ok: true, text: longOutput }, dynamic: true });
  });

  it("preserves short outputs, failed outputs, non-machine tools, and preliminary chunks", async () => {
    const chunks: UIMessageChunk[] = [
      { type: "tool-input-available", toolCallId: "call-short", toolName: "bash", input: { command: "ls" } },
      { type: "tool-output-available", toolCallId: "call-short", output: { ok: true, text: "x".repeat(1_999) } },
      { type: "tool-input-available", toolCallId: "call-fail", toolName: "bash", input: { command: "false" } },
      { type: "tool-output-available", toolCallId: "call-fail", output: { ok: false, text: longOutput } },
      { type: "tool-input-available", toolCallId: "call-other", toolName: "subagent_read", input: { subagent: "s1" } },
      { type: "tool-output-available", toolCallId: "call-other", output: { ok: true, text: longOutput } },
      { type: "tool-input-available", toolCallId: "call-prelim", toolName: "bash", input: { command: "pnpm build" } },
      { type: "tool-output-available", toolCallId: "call-prelim", output: { ok: true, text: longOutput }, preliminary: true },
      { type: "tool-output-available", toolCallId: "call-prelim", output: { ok: true, text: longOutput } },
    ];

    const streamed = await deferred(chunks);

    expect(streamed.slice(0, 8)).toEqual(chunks.slice(0, 8));
    expect(streamed[8]).toEqual({
      type: "tool-output-available",
      toolCallId: "call-prelim",
      output: { ok: true, text: "", deferredContent: { threadId: "thread-1", messageId: "message-1", toolCallId: "call-prelim" } },
    });
  });
});
