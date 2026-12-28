import { readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { Effect, Layer, Option } from "effect";
import { HttpServerRequest } from "effect/http";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { agentUIStream } from "#/trigger/streams";

import { ConvexServer } from "./convex-server";
import { AGENT_TASK_ID, agentRunTags } from "./trigger-agent-contract";
import { type TriggerAgentRun, TriggerRuns } from "./trigger-agent-run-server";
import { agentRunStreamResponse } from "./trigger-agent-stream-server";
import { TriggerChatTransport } from "./trigger-chat-transport";
import { repairUIMessageStreamProtocol } from "./ui-message-stream-protocol";

const target = { projectId: "project-1", threadId: "thread-1" };
const run = { isCompleted: false, taskIdentifier: AGENT_TASK_ID, tags: agentRunTags(target) } as TriggerAgentRun;
const services = Layer.mergeAll(
  Layer.succeed(TriggerRuns, TriggerRuns.of({ retrieve: () => Effect.succeed(Option.some(run)), cancel: () => Effect.void })),
  Layer.succeed(ConvexServer, { query: () => Effect.succeed(null), mutation: () => Effect.succeed(null) } as never),
  Layer.succeed(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request("http://localhost"))),
);

const words = (type: "text-delta" | "reasoning-delta", id: string, text: string): UIMessageChunk[] =>
  text.split(/(?<= )/).map((delta) => ({ type, id, delta }));
const inputDeltas = (toolCallId: string, input: unknown): UIMessageChunk[] =>
  JSON.stringify(input).match(/.{1,6}/gs)!.map((inputTextDelta) => ({ type: "tool-input-delta", toolCallId, inputTextDelta }));

const readInput = { path: "src/app.ts" };
const bashInput = { command: "pnpm test" };
const [readA, readB, ...readRest] = inputDeltas("read", readInput);
const [bashA, bashB, ...bashRest] = inputDeltas("bash", bashInput);
const turn: UIMessageChunk[] = [
  { type: "start", messageId: "assistant-1", messageMetadata: { model: "opus" } },
  { type: "start-step" },
  { type: "reasoning-start", id: "0" },
  ...words("reasoning-delta", "0", "Look at the café first 🙂 "),
  { type: "reasoning-end", id: "0" },
  { type: "text-start", id: "1", providerMetadata: { openai: { itemId: "msg-1" } } },
  ...words("text-delta", "1", "I will read "),
  { type: "text-delta", id: "1", delta: "the ", providerMetadata: { google: { thoughtSignature: "sig-1" } } },
  ...words("text-delta", "1", "file and test."),
  { type: "text-end", id: "1" },
  ...words("text-delta", "1", " Now."),
  { type: "text-end", id: "1" },
  { type: "tool-input-start", toolCallId: "read", toolName: "read" },
  { type: "tool-input-start", toolCallId: "bash", toolName: "bash", dynamic: true },
  readA!, bashA!, readB!, bashB!,
  ...readRest,
  { type: "tool-input-available", toolCallId: "read", toolName: "read", input: readInput },
  ...bashRest,
  { type: "tool-input-available", toolCallId: "bash", toolName: "bash", input: bashInput, dynamic: true },
  { type: "tool-output-available", toolCallId: "bash", output: { ok: true, text: "running" }, preliminary: true, dynamic: true },
  { type: "tool-output-available", toolCallId: "read", output: { ok: true, text: "export {}" } },
  { type: "tool-output-error", toolCallId: "bash", errorText: "The machine went away.", dynamic: true },
  { type: "finish-step" },
  { type: "start-step" },
  { type: "data-compaction", data: { at: 1 } },
  { type: "tool-input-start", toolCallId: "edit", toolName: "edit" },
  ...inputDeltas("edit", { path: "a.ts", edits: [] }).slice(0, 3),
  { type: "tool-input-error", toolCallId: "edit", toolName: "edit", input: null, errorText: "Cut off." },
  { type: "tool-input-start", toolCallId: "write", toolName: "write" },
  ...inputDeltas("write", { path: "b.ts", content: "unfinished" }).slice(0, 4),
  { type: "text-start", id: "2" },
  ...words("text-delta", "2", "All of it is done."),
  { type: "text-end", id: "2" },
  { type: "finish-step" },
  { type: "finish", messageMetadata: { usage: { totalTokens: 3 } } },
];

function streamFrom(chunks: ReadonlyArray<UIMessageChunk>, onCancel?: () => void) {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (!onCancel) controller.close();
    },
    cancel: onCancel,
  });
}

const storeRun = (read: (startIndex: number) => ReadableStream<UIMessageChunk>) =>
  vi.spyOn(agentUIStream, "read").mockImplementation(async (_runId, options) => read(options?.startIndex ?? 0) as never);

const respond = (startIndex: number, merged: boolean) =>
  Effect.runPromise(agentRunStreamResponse({
    thread: { ...target, updatedAt: 0 }, runId: "run-1", startIndex, merged, signal: new AbortController().signal,
  }).pipe(Effect.provide(services)));

const sse = (chunks: ReadonlyArray<unknown>) => `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;

async function openTurn(connections: Array<(body: string) => string> = [], options: { merged?: boolean } = {}) {
  const starts: number[] = [];
  const transport = new TriggerChatTransport({
    api: "http://localhost/api/agent",
    reconnectDelayInMs: 0,
    fetch: async (input) => {
      const query = new URL(input instanceof Request ? input.url : input).searchParams;
      const startIndex = Number(query.get("startIndex"));
      starts.push(startIndex);
      const response = await respond(startIndex, (options.merged ?? true) && query.get("merged") === "1");
      const cut = connections[starts.length - 1];
      return cut ? new Response(cut(await response.text()), response) : response;
    },
  });
  const chunks: UIMessageChunk[] = [];
  const stream = (await transport.reconnectToStream({ chatId: "run-1" }))!.pipeThrough(new TransformStream<UIMessageChunk, UIMessageChunk>({
    transform(chunk, controller) {
      chunks.push(chunk);
      controller.enqueue(chunk);
    },
  }));
  let message: UIMessage | undefined;
  for await (const next of readUIMessageStream({ stream: repairUIMessageStreamProtocol(stream), terminateOnError: true })) message = next;
  return { message, chunks, starts };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("merged run stream", () => {
  it("joins the waiting deltas, drops tool input that is already complete, and says where each joined chunk ends", async () => {
    storeRun((startIndex) => streamFrom([
      { type: "text-start", id: "1" },
      ...words("text-delta", "1", "one two three"),
      { type: "text-end", id: "1" },
      { type: "tool-input-start", toolCallId: "bash", toolName: "bash" },
      ...inputDeltas("bash", bashInput),
      { type: "tool-input-available", toolCallId: "bash", toolName: "bash", input: bashInput },
      { type: "finish" },
    ].slice(startIndex) as UIMessageChunk[]));

    expect(await (await respond(0, true)).text()).toBe(sse([
      { type: "text-start", id: "1" },
      { type: "data-position", data: 3 },
      { type: "text-delta", id: "1", delta: "one two three" },
      { type: "text-end", id: "1" },
      { type: "tool-input-start", toolCallId: "bash", toolName: "bash" },
      { type: "data-position", data: 6 + inputDeltas("bash", bashInput).length },
      { type: "tool-input-available", toolCallId: "bash", toolName: "bash", input: bashInput },
      { type: "finish" },
    ]));
  });

  it("sends a client that did not ask for merging every chunk as it was stored", async () => {
    storeRun((startIndex) => streamFrom(turn.slice(startIndex)));

    expect(await (await respond(0, false)).text()).toBe(sse(turn));
    expect(await (await respond(7, false)).text()).toBe(sse(turn.slice(7)));
  });

  it("builds the same message as the unmerged stream", async () => {
    storeRun((startIndex) => streamFrom(turn.slice(startIndex)));

    const plain = await openTurn([], { merged: false });
    const merged = await openTurn();

    expect(plain.chunks).toEqual(turn);
    expect(merged.message).toStrictEqual(plain.message);
    expect(merged.chunks.length).toBeLessThan(turn.length * 0.7);
    expect(merged.chunks.some((chunk) => chunk.type === "data-position")).toBe(false);
  });

  it("neither repeats nor loses a chunk when the connection drops at any point", async () => {
    storeRun((startIndex) => streamFrom(turn.slice(startIndex)));
    const { message } = await openTurn([], { merged: false });
    const events = (await (await respond(0, true)).text()).split(/(?<=\n\n)/);

    let sent = "";
    for (const event of events) {
      for (const cut of [sent.length, sent.length + event.length / 2, sent.length + event.length - 1]) {
        const reopened = await openTurn([(body) => body.slice(0, cut)]);
        expect(reopened.message, `cut after ${cut} characters`).toStrictEqual(message);
      }
      sent += event;
    }
  });

  it("continues from any chunk the turn had reached when the connection closed", async () => {
    let reads = 0;
    let reached = 0;
    storeRun((startIndex) => streamFrom(turn.slice(startIndex, reads++ === 0 ? reached : undefined)));
    const { message } = await openTurn([], { merged: false }).finally(() => { reached = turn.length; });

    for (reached = 0; reached < turn.length; reached++) {
      reads = 0;
      const reopened = await openTurn();
      expect(reopened.starts).toEqual([0, reached]);
      expect(reopened.message, `closed at chunk ${reached}`).toStrictEqual(message);
    }
  });

  it("passes a live chunk on without holding it for the next one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] });
    let live!: ReadableStreamDefaultController<UIMessageChunk>;
    storeRun(() => new ReadableStream({ start: (controller) => { live = controller; } }));
    const reader = (await respond(0, true)).body!.pipeThrough(new TextDecoderStream()).getReader();

    for (const chunk of words("text-delta", "1", "one two three")) {
      live.enqueue(chunk);
      expect((await reader.read()).value).toBe(`data: ${JSON.stringify(chunk)}\n\n`);
    }
  });

  it("delivers what is waiting before a failed read ends the response", async () => {
    storeRun((startIndex) => {
      let sent = false;
      return new ReadableStream({
        pull(controller) {
          if (sent) controller.error(new Error("read failed"));
          else for (const chunk of turn.slice(startIndex, 8)) controller.enqueue(chunk);
          sent = true;
        },
      });
    });
    const reader = (await respond(0, true)).body!.pipeThrough(new TextDecoderStream()).getReader();
    let body = "";
    await expect((async () => {
      for (;;) body += (await reader.read()).value;
    })()).rejects.toThrow("read failed");
    expect(body).toContain("Look at the café first");
  });

  it("stops reading the run when the turn finishes or the client leaves", async () => {
    const cancelled = vi.fn();
    storeRun(() => streamFrom(turn, cancelled));
    await (await respond(0, true)).text();
    expect(cancelled).toHaveBeenCalledTimes(1);

    storeRun(() => streamFrom(turn.slice(0, 5), cancelled));
    const reader = (await respond(0, true)).body!.getReader();
    await reader.read();
    await reader.cancel();
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledTimes(2));
  });
});
