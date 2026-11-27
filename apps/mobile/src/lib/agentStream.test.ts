import { assert, describe, it } from "@effect/vitest";
import { createUIMessageStreamResponse, type UIMessage, type UIMessageChunk } from "ai";
import { Effect, Fiber, Layer, Option, Stream } from "effect";
import { TestClock } from "effect/testing";
import { vi } from "vite-plus/test";

import { WebApi } from "../api/WebApi";
import { SESSION_KEY } from "../auth/Session";
import type { FakeHandler, FakeRequest } from "../testing/fakeWeb";
import { layerTestSession, sessionJson, TestKeychain } from "../testing/session";
import { agentRunMessages, startAgentRun } from "./agentStream";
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

/** `WebApi` signed in, with the run's stream answered by `responses` in turn. */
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

/** Lets response bodies parse, then moves the test clock in small steps. */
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

  it.effect("backs off before reconnecting after a transient status", () => {
    const { requests, layer } = streaming([
      Effect.sync(() => Response.json({ error: "Busy" }, { status: 503 })),
      Effect.sync(() => chunkResponse({ type: "start", messageId: "assistant-1" }, { type: "finish" })),
    ]);
    const { statuses, messages } = readRun();
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Stream.runCollect(messages));
      yield* advance(200);
      assert.strictEqual(requests.length, 1);
      yield* advance(50);
      assert.strictEqual(requests.length, 2);

      assert.strictEqual((yield* Fiber.join(fiber)).at(-1)?.id, "assistant-1");
      assert.deepStrictEqual(startIndexes(requests), ["0", "0"]);
      assert.deepStrictEqual(statuses, ["connecting", "reconnecting", "streaming"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("stops at a status it will not retry", () => {
    const { requests, layer } = streaming([Effect.sync(() => new Response("Forbidden", { status: 403 }))]);
    const { messages } = readRun();
    return Effect.gen(function* () {
      const error = yield* Effect.flip(Stream.runDrain(messages));

      assert.strictEqual(error.reason._tag, "RunStreamBadStatus");
      assert.isFalse(shouldReconnectAfterStreamError(error));
      assert.strictEqual(requests.length, 1);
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

  it.effect("aborts the request when interrupted", () => {
    let aborted = false;
    const { requests, layer } = streaming([Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => {
      aborted = true;
    })))]);
    const { messages } = readRun();
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Stream.runDrain(messages));
      yield* advance(50);
      assert.strictEqual(requests.length, 1);

      yield* Fiber.interrupt(fiber);
      yield* advance(50);
      assert.isTrue(aborted);
    }).pipe(Effect.provide(layer));
  });
});

describe("startAgentRun", () => {
  const start = startAgentRun("project-1", "thread-1", { message: { id: "message-1" } });

  it.effect("returns the run and assistant message the route started", () => {
    const { requests, layer } = streaming([Effect.sync(() => Response.json({}, {
      headers: { "x-trigger-run-id": "run-1", "x-assistant-message-id": "assistant-1" },
    }))]);
    return Effect.gen(function* () {
      const run = yield* start;

      assert.strictEqual(run.runId, "run-1");
      assert.deepStrictEqual(run.assistantMessageId, Option.some("assistant-1"));
      assert.strictEqual(requests[0]?.url.pathname, "/api/project/project-1/thread/thread-1/agent");
      assert.deepStrictEqual(requests[0]?.body, { message: { id: "message-1" } });
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails when the run has no live response ID", () => {
    const { layer } = streaming([Effect.sync(() => Response.json({}))]);
    return Effect.gen(function* () {
      const error = yield* Effect.flip(start);
      assert.strictEqual(error.message, "The agent started without a live response ID.");
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with the route's error message", () => {
    const { layer } = streaming([Effect.sync(() => Response.json({ error: "Connect Codex first." }, { status: 409 }))]);
    return Effect.gen(function* () {
      const error = yield* Effect.flip(start);
      assert.strictEqual(error.message, "Connect Codex first.");
    }).pipe(Effect.provide(layer));
  });
});
