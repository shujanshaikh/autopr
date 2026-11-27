import { assert, describe, it } from "@effect/vitest";
import { createUIMessageStreamResponse, type UIMessageChunk } from "ai";
import { Clock, Effect, Fiber, Logger, Stream } from "effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { TestClock } from "effect/testing";
import { expect, vi } from "vite-plus/test";

import { readRunChunks, runChunks, RunStreamBadStatus, RunStreamError, type RunStreamStatus } from "./run-stream";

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

const respond = (response: Response) => Effect.succeed(HttpClientResponse.fromWeb(HttpClientRequest.get("/stream"), response));
const offline = Effect.fail(new TypeError("offline"));

/** A request that answers each call with the next outcome and records when it was made. */
const scripted = (outcomes: ReadonlyArray<Effect.Effect<HttpClientResponse.HttpClientResponse, TypeError>>) => {
  const calls: Array<{ startIndex: number; at: number }> = [];
  const request = (startIndex: number) =>
    Effect.gen(function* () {
      calls.push({ startIndex, at: yield* Clock.currentTimeMillis });
      return yield* outcomes[Math.min(calls.length, outcomes.length) - 1]!;
    });
  return { calls, request };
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

const captureErrorLogs = () => {
  const logs: unknown[] = [];
  const layer = Logger.layer([
    Logger.make(({ logLevel, message }) => {
      if (logLevel === "Error") logs.push(message);
    }),
  ]);
  return { logs, layer };
};

describe("runChunks", () => {
  it.effect("backs off exponentially up to 2s and restarts the backoff after a chunk", () => {
    const { logs, layer } = captureErrorLogs();
    return Effect.gen(function* () {
      const { calls, request } = scripted([
        offline,
        offline,
        offline,
        offline,
        offline,
        Effect.suspend(() => respond(chunkResponse({ type: "start" }))),
        offline,
        Effect.suspend(() => respond(chunkResponse({ type: "finish" }))),
      ]);

      const fiber = yield* runChunks({ request }).pipe(Stream.runCollect, Effect.forkChild);
      yield* advance(10_000);
      const chunks = yield* Fiber.join(fiber);

      assert.deepStrictEqual(chunks, [{ type: "start" }, { type: "finish" }]);
      assert.deepStrictEqual(calls.map((call) => call.startIndex), [0, 0, 0, 0, 0, 0, 1, 1]);
      const gaps = calls.slice(1).map((call, index) => call.at - calls[index]!.at);
      assert.deepStrictEqual(gaps, [250, 500, 1000, 2000, 2000, 0, 250]);
      // Logged on the first failure and every fifth one after.
      assert.strictEqual(logs.length, 3);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with RetriesExhausted after maxConsecutiveErrors", () =>
    Effect.gen(function* () {
      const { calls, request } = scripted([offline]);

      const fiber = yield* runChunks({ request, maxConsecutiveErrors: 3 }).pipe(Stream.runCollect, Effect.flip, Effect.forkChild);
      yield* advance(5_000);
      const error = yield* Fiber.join(fiber);

      assert.instanceOf(error, RunStreamError);
      assert.strictEqual(error.reason._tag, "RunStreamRetriesExhausted");
      assert.strictEqual(error.message, "Failed to reconnect after 3 consecutive errors. Last error: offline");
      assert.strictEqual(calls.length, 3);
    }).pipe(Effect.provide(Logger.layer([]))));

  it.effect("keeps backing off on empty reads without exhausting retries", () => {
    const { logs, layer } = captureErrorLogs();
    return Effect.gen(function* () {
      const { calls, request } = scripted([
        Effect.suspend(() => respond(chunkResponse())),
        Effect.suspend(() => respond(chunkResponse())),
        Effect.suspend(() => respond(chunkResponse())),
        Effect.suspend(() => respond(chunkResponse({ type: "finish" }))),
      ]);

      const fiber = yield* runChunks({ request, maxConsecutiveErrors: 2 }).pipe(Stream.runCollect, Effect.forkChild);
      yield* advance(5_000);

      assert.deepStrictEqual(yield* Fiber.join(fiber), [{ type: "finish" }]);
      assert.deepStrictEqual(calls.slice(1).map((call, index) => call.at - calls[index]!.at), [250, 500, 1000]);
      assert.strictEqual(logs.length, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails fast with BadStatus on a non-retryable status", () =>
    Effect.gen(function* () {
      const { calls, request } = scripted([Effect.suspend(() => respond(new Response("unauthorized", { status: 401 })))]);

      const error = yield* runChunks({ request }).pipe(Stream.runCollect, Effect.flip);

      assert.strictEqual(error.reason._tag, "RunStreamBadStatus");
      assert.strictEqual(error.message, "Failed to reconnect to agent: 401 unauthorized");
      assert.strictEqual(calls.length, 1);
    }));

  it.effect("retries a retryable status and reports each connection status", () =>
    Effect.gen(function* () {
      const statuses: RunStreamStatus[] = [];
      const { request } = scripted([
        Effect.suspend(() => respond(new Response("busy", { status: 503 }))),
        Effect.suspend(() => respond(chunkResponse({ type: "start" }))),
        Effect.suspend(() => respond(chunkResponse({ type: "finish" }))),
      ]);

      const fiber = yield* runChunks({
        request,
        onStatus: (status) => Effect.sync(() => statuses.push(status)),
      }).pipe(Stream.runCollect, Effect.forkChild);
      yield* advance(1_000);

      assert.deepStrictEqual(yield* Fiber.join(fiber), [{ type: "start" }, { type: "finish" }]);
      assert.deepStrictEqual(statuses, ["connecting", "reconnecting", "streaming", "reconnecting", "streaming"]);
    }).pipe(Effect.provide(Logger.layer([]))));

  it.effect("starts from startIndex", () =>
    Effect.gen(function* () {
      const { calls, request } = scripted([Effect.suspend(() => respond(chunkResponse({ type: "finish" })))]);

      yield* runChunks({ request, startIndex: 4 }).pipe(Stream.runDrain);

      assert.deepStrictEqual(calls.map((call) => call.startIndex), [4]);
    }));
});

async function drain(chunks: AsyncGenerator<UIMessageChunk, { finished: boolean; chunkIndex: number }>) {
  const read: UIMessageChunk[] = [];
  while (true) {
    const next = await chunks.next();
    if (next.done) return { read, result: next.value };
    read.push(next.value);
  }
}

describe("readRunChunks", () => {
  it("resumes from the next chunk and returns whether finish arrived", async () => {
    const request = vi
      .fn<(startIndex: number) => Promise<Response>>()
      .mockResolvedValueOnce(chunkResponse({ type: "start" }))
      .mockResolvedValueOnce(chunkResponse({ type: "finish" }));

    const { read, result } = await drain(readRunChunks({ request }));

    expect(read).toEqual([{ type: "start" }, { type: "finish" }]);
    expect(result).toEqual({ finished: true, chunkIndex: 2 });
    expect(request.mock.calls.map(([startIndex]) => startIndex)).toEqual([0, 1]);
  });

  it("throws the stream error on a non-retryable status", async () => {
    const request = vi.fn(() => Promise.resolve(new Response("unauthorized", { status: 401 })));

    const error = await drain(readRunChunks({ request })).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RunStreamBadStatus);
    expect(error).toMatchObject({ status: 401, message: "Failed to reconnect to agent: 401 unauthorized" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("returns unfinished as soon as the signal aborts during a backoff", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const controller = new AbortController();
    const request = vi.fn(() => Promise.reject(new TypeError("offline")));

    const reading = drain(readRunChunks({ request, signal: controller.signal, reconnectDelayInMs: 60_000 }));
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(reading).resolves.toEqual({ read: [], result: { finished: false, chunkIndex: 0 } });
    expect(request).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it("does not read ahead of a paused consumer that then aborts", async () => {
    const controller = new AbortController();
    const request = vi
      .fn<(startIndex: number) => Promise<Response>>()
      .mockResolvedValueOnce(chunkResponse({ type: "start" }))
      .mockResolvedValueOnce(chunkResponse({ type: "finish" }));
    const chunks = readRunChunks({ request, signal: controller.signal });

    await expect(chunks.next()).resolves.toEqual({ done: false, value: { type: "start" } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(request).toHaveBeenCalledTimes(1);
    controller.abort();

    await expect(chunks.next()).resolves.toEqual({ done: true, value: { finished: false, chunkIndex: 1 } });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("cancels a realtime read that stays open after finish", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "finish" })}\n\n`));
      },
      cancel,
    });

    const { result } = await drain(readRunChunks({ request: () => Promise.resolve(new Response(body)) }));

    expect(result).toEqual({ finished: true, chunkIndex: 1 });
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
  });
});
