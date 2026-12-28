import { assert, describe, it } from "@effect/vitest";
import { createUIMessageStreamResponse, type UIMessageChunk } from "ai";
import { Effect, Fiber, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";
import { vi } from "vite-plus/test";

import { WebApi } from "../api/WebApi";
import { SESSION_KEY } from "../auth/Session";
import type { FakeHandler, FakeRequest } from "../testing/fakeWeb";
import { everyKindOfChunk } from "../testing/replyChunks";
import { layerTestSession, sessionJson, TestKeychain } from "../testing/session";
import { agentRunMessages, ReplyConnection } from "./agentStream";
import { shouldReconnectAfterStreamError } from "./threadStreamState";

vi.mock("expo-secure-store", () => ({}));
vi.mock("expo-web-browser", () => ({}));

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

const streaming = (responses: ReadonlyArray<Effect.Effect<Response, Error>>) => {
  const keychain = new TestKeychain();
  keychain.items.set(SESSION_KEY, JSON.stringify(sessionJson("a")));
  const requests: FakeRequest[] = [];
  const handler: FakeHandler = (request) => {
    requests.push(request);
    return responses[Math.min(requests.length, responses.length) - 1]!;
  };
  const layer = WebApi.layer.pipe(Layer.provideMerge(layerTestSession({ keychain, handler })));
  return { requests, layer };
};

const readRun = (assistantMessageId?: string, connection = new ReplyConnection("active")) => {
  const statuses: string[] = [];
  const messages = agentRunMessages({
    projectId: "project-1",
    threadId: "thread-1",
    runId: "run-1",
    assistantMessageId,
    connection,
    onStatus: (status) => Effect.sync(() => void statuses.push(status)),
  }).pipe(Stream.map((copyMessage) => copyMessage()));
  return { statuses, messages };
};

const advance = Effect.fnUntraced(function* (millis: number) {
  const settle = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  for (let elapsed = 0; elapsed < millis; elapsed += 50) {
    yield* settle;
    yield* TestClock.adjust(50);
  }
  yield* settle;
});

const startIndexes = (requests: ReadonlyArray<FakeRequest>) => requests.map((request) => request.url.searchParams.get("startIndex"));

describe("agentRunMessages", () => {
  it.effect("resumes from the next indexed chunk after a stream closes", () => {
    const { requests, layer } = streaming([
      Effect.sync(() => chunkResponse({ type: "start", messageId: "assistant-1" })),
      Effect.sync(() => chunkResponse({ type: "finish" })),
    ]);
    const { statuses, messages } = readRun();
    return Effect.gen(function* () {
      const read = yield* Stream.runCollect(messages);

      assert.strictEqual(read.at(-1)?.id, "assistant-1");
      assert.deepStrictEqual(startIndexes(requests), ["0", "1"]);
      assert.strictEqual(requests[0]?.url.pathname, "/api/project/project-1/thread/thread-1/agent/run-1/stream");
      assert.strictEqual(requests[0]?.headers.accept, "text/event-stream");
      assert.strictEqual(requests[0]?.headers.authorization, "Bearer access-token-a");
      assert.deepStrictEqual(statuses, ["connecting", "streaming", "reconnecting", "streaming"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps the reply's metadata when only the finish chunk is left to read", () => {
    const metadata = { usage: { totalTokens: 3 }, run: { startedAt: 1, completedAt: 2, durationSeconds: 1 } };
    const { requests, layer } = streaming([
      Effect.sync(() => chunkResponse(
        { type: "start", messageId: "assistant-1" },
        { type: "text-start", id: "text-1" },
        { type: "text-delta", id: "text-1", delta: "Done" },
        { type: "text-end", id: "text-1" },
      )),
      Effect.sync(() => chunkResponse({ type: "finish", messageMetadata: metadata })),
    ]);
    const { messages } = readRun();
    return Effect.gen(function* () {
      const last = (yield* Stream.runCollect(messages)).at(-1);

      assert.deepStrictEqual(startIndexes(requests), ["0", "4"]);
      assert.deepStrictEqual(last?.metadata, metadata);
      assert.strictEqual(last?.parts.length, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("continues a stream that omits start by using the canonical assistant message", () => {
    const { layer } = streaming([
      Effect.sync(() => chunkResponse({ type: "text-start", id: "text-1" }, { type: "text-delta", id: "text-1", delta: "Smooth" })),
      Effect.sync(() => chunkResponse({ type: "text-end", id: "text-1" }, { type: "finish" })),
    ]);
    const { messages } = readRun("assistant-canonical");
    return Effect.gen(function* () {
      const last = (yield* Stream.runCollect(messages)).at(-1);

      assert.strictEqual(last?.id, "assistant-canonical");
      assert.deepStrictEqual(last?.parts, [{ type: "text", text: "Smooth", state: "done", providerMetadata: undefined }]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("never deep-copies the reply while chunks arrive", () => {
    const { layer } = streaming([Effect.sync(() => chunkResponse(
      { type: "start", messageId: "assistant-1" },
      { type: "text-start", id: "text-1" },
      ...Array.from({ length: 50 }, (): UIMessageChunk => ({ type: "text-delta", id: "text-1", delta: "word " })),
      { type: "text-end", id: "text-1" },
      { type: "finish" },
    ))]);
    const { messages } = readRun();
    return Effect.gen(function* () {
      const clone = vi.spyOn(globalThis, "structuredClone");
      yield* Effect.addFinalizer(() => Effect.sync(() => clone.mockRestore()));
      const read = yield* Stream.runCollect(messages);

      assert.strictEqual(clone.mock.calls.length, 0);
      assert.deepStrictEqual(read.at(-1)?.parts, [{ type: "text", text: "word ".repeat(50), state: "done", providerMetadata: undefined }]);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("fails with the run's error chunk and stops reading", () => {
    const { requests, layer } = streaming([Effect.sync(() => chunkResponse({ type: "error", errorText: "The model refused." }))]);
    const { messages } = readRun();
    return Effect.gen(function* () {
      const error = yield* Effect.flip(Stream.runDrain(messages));

      assert.strictEqual(error.reason._tag, "RunStreamReadFailed");
      assert.strictEqual(error.message, "The model refused.");
      assert.isTrue(shouldReconnectAfterStreamError(error));
      yield* advance(50);
      const settled = requests.length;
      yield* advance(500);
      assert.strictEqual(requests.length, settled);
    }).pipe(Effect.provide(layer));
  });

  it.effect("shows the text that arrived before the run failed", () => {
    const { layer } = streaming([Effect.sync(() => chunkResponse(
      { type: "start", messageId: "assistant-1" },
      { type: "text-start", id: "text-1" },
      { type: "text-delta", id: "text-1", delta: "Half an answer" },
      { type: "error", errorText: "The model refused." },
    ))]);
    const { messages } = readRun();
    return Effect.gen(function* () {
      const shown: unknown[] = [];
      const error = yield* Effect.flip(Stream.runForEach(messages, (message) => Effect.sync(() => void shown.push(message.parts))));

      assert.strictEqual(error.message, "The model refused.");
      assert.deepStrictEqual(shown.at(-1), [{ type: "text", text: "Half an answer", state: "streaming", providerMetadata: undefined }]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("closes the request and ignores later chunks once the reader leaves", () => {
    let body: ReadableStreamDefaultController<string> | undefined;
    let closed = false;
    const { requests, layer } = streaming([Effect.sync(() => new Response(new ReadableStream<string>({
      start(controller) {
        body = controller;
        controller.enqueue(`data: ${JSON.stringify({ type: "start", messageId: "assistant-1" })}\n\n`);
      },
      cancel() {
        closed = true;
      },
    }).pipeThrough(new TextEncoderStream())))]);
    const { messages } = readRun();
    return Effect.gen(function* () {
      const shown: string[] = [];
      const fiber = yield* Effect.forkChild(Stream.runForEach(messages, (message) => Effect.sync(() => void shown.push(message.id))));
      yield* advance(100);
      assert.deepStrictEqual(shown, ["assistant-1"]);

      yield* Fiber.interrupt(fiber);
      yield* advance(100);
      assert.isTrue(closed);
      assert.throws(() => body?.enqueue("data: late\n\n"));
      yield* advance(5_000);
      assert.strictEqual(requests.length, 1);
      assert.strictEqual(shown.length, 1);
    }).pipe(Effect.provide(layer));
  });
});

describe("leaving the app during a reply", () => {
  const sse = (chunks: UIMessageChunk[]) => chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");

  const hangingServer = (textFor: (startIndex: number, request: number) => string) => {
    const keychain = new TestKeychain();
    keychain.items.set(SESSION_KEY, JSON.stringify(sessionJson("a")));
    const requests: { readonly startIndex: number; closed: boolean }[] = [];
    const handler: FakeHandler = ({ url }) => Effect.sync(() => {
      const request = { startIndex: Number(url.searchParams.get("startIndex")), closed: false };
      const text = textFor(request.startIndex, requests.push(request));
      return new Response(new ReadableStream<Uint8Array>({
        start: (controller) => {
          if (text) controller.enqueue(new TextEncoder().encode(text));
        },
        cancel: () => {
          request.closed = true;
        },
      }));
    });
    return { requests, layer: WebApi.layer.pipe(Layer.provideMerge(layerTestSession({ keychain, handler }))) };
  };

  it.effect("continues from the next chunk wherever the reply was cut", () => Effect.gen(function* () {
    const turn = everyKindOfChunk();
    const whole = hangingServer(() => sse(turn));
    const expected = (yield* Stream.runCollect(readRun().messages).pipe(Effect.provide(whole.layer))).at(-1);

    for (let cut = 0; cut < turn.length; cut++) {
      const next = sse([turn[cut]!]);
      for (const half of ["", next.slice(0, next.length / 2)]) {
        const connection = new ReplyConnection("active");
        const { requests, layer } = hangingServer((startIndex, request) =>
          request === 1 ? sse(turn.slice(0, cut)) + half : sse(turn.slice(startIndex)));
        const fiber = yield* Effect.forkChild(Stream.runCollect(readRun(undefined, connection).messages).pipe(Effect.provide(layer)));
        yield* advance(50);
        connection.follow("background");
        yield* advance(100);
        assert.deepStrictEqual(requests, [{ startIndex: 0, closed: true }]);

        connection.follow("active");
        yield* advance(50);
        assert.deepStrictEqual(requests.map(({ startIndex }) => startIndex), [0, cut]);
        assert.deepStrictEqual((yield* Fiber.join(fiber)).at(-1), expected);
      }
    }
  }), 30_000);

  it.effect("keeps the same request while the app is only inactive", () => {
    const connection = new ReplyConnection("active");
    const { requests, layer } = hangingServer(() => sse(everyKindOfChunk().slice(0, 5)));
    return Effect.gen(function* () {
      yield* Effect.forkChild(Stream.runDrain(readRun(undefined, connection).messages));
      yield* advance(50);
      for (const state of ["inactive", "active", "inactive", "active"] as const) {
        connection.follow(state);
        yield* advance(50);
      }
      assert.deepStrictEqual(requests, [{ startIndex: 0, closed: false }]);

      connection.follow("background");
      yield* advance(50);
      assert.deepStrictEqual(requests, [{ startIndex: 0, closed: true }]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("replaces a request that never answers, even when the app returns at once", () => {
    const connection = new ReplyConnection("active");
    const turn = everyKindOfChunk();
    const { requests, layer } = hangingServer((startIndex, request) => request < 4 ? "" : sse(turn.slice(startIndex)));
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Stream.runDrain(readRun(undefined, connection).messages));
      for (let away = 0; away < 3; away++) {
        yield* advance(50);
        connection.follow("background");
        connection.follow("inactive");
        connection.follow("active");
      }
      yield* advance(50);
      yield* Fiber.join(fiber);
      assert.deepStrictEqual(requests.map(({ closed }) => closed), [true, true, true, true]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("sends nothing while the app is in the background or after the reader leaves", () => {
    const connection = new ReplyConnection("background");
    const { requests, layer } = hangingServer(() => "");
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Stream.runDrain(readRun(undefined, connection).messages));
      yield* advance(5_000);
      assert.strictEqual(requests.length, 0);

      yield* Fiber.interrupt(fiber);
      connection.follow("active");
      yield* advance(5_000);
      assert.strictEqual(requests.length, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("drops a request whose answer has not arrived", () => {
    const connection = new ReplyConnection("active");
    let dropped = false;
    const { requests, layer } = streaming([
      Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => {
        dropped = true;
      }))),
      Effect.sync(() => chunkResponse(...everyKindOfChunk())),
    ]);
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Stream.runCollect(readRun(undefined, connection).messages));
      yield* advance(50);
      connection.follow("background");
      yield* advance(50);
      assert.isTrue(dropped);

      connection.follow("active");
      assert.strictEqual((yield* Fiber.join(fiber)).at(-1)?.id, "assistant-1");
      assert.deepStrictEqual(startIndexes(requests), ["0", "0"]);
    }).pipe(Effect.provide(layer));
  });
});
