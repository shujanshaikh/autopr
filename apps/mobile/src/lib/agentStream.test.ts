import { assert, describe, it } from "@effect/vitest";
import { createUIMessageStreamResponse, type UIMessage, type UIMessageChunk } from "ai";
import { Effect, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";
import { vi } from "vite-plus/test";

import { WebApi } from "../api/WebApi";
import { SESSION_KEY } from "../auth/Session";
import type { FakeHandler, FakeRequest } from "../testing/fakeWeb";
import { layerTestSession, sessionJson, TestKeychain } from "../testing/session";
import { agentRunMessages } from "./agentStream";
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

const readRun = (initialMessage?: UIMessage) => {
  const statuses: string[] = [];
  const messages = agentRunMessages({
    projectId: "project-1",
    threadId: "thread-1",
    runId: "run-1",
    initialMessage,
    onStatus: (status) => Effect.sync(() => void statuses.push(status)),
  });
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
    const { messages } = readRun({ id: "assistant-canonical", role: "assistant", parts: [] });
    return Effect.gen(function* () {
      const last = (yield* Stream.runCollect(messages)).at(-1);

      assert.strictEqual(last?.id, "assistant-canonical");
      assert.deepStrictEqual(last?.parts, [{ type: "text", text: "Smooth", state: "done", providerMetadata: undefined }]);
    }).pipe(Effect.provide(layer));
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
});
