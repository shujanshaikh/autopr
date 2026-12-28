import { assert, describe, it } from "@effect/vitest";
import type { UIMessageChunk } from "ai";
import { Clock, Effect, Stream } from "effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { positionChunk, runChunks } from "./run-stream";

const respond = (response: Response) => Effect.succeed(HttpClientResponse.fromWeb(HttpClientRequest.get("/stream"), response));

const scripted = (outcomes: ReadonlyArray<Effect.Effect<HttpClientResponse.HttpClientResponse, TypeError>>) => {
  const calls: Array<{ startIndex: number; at: number }> = [];
  const request = (startIndex: number) =>
    Effect.gen(function* () {
      calls.push({ startIndex, at: yield* Clock.currentTimeMillis });
      return yield* outcomes[Math.min(calls.length, outcomes.length) - 1]!;
    });
  return { calls, request };
};

describe("runChunks", () => {
  it.effect("fails fast with BadStatus on a non-retryable status", () =>
    Effect.gen(function* () {
      const { calls, request } = scripted([Effect.suspend(() => respond(new Response("unauthorized", { status: 401 })))]);

      const error = yield* runChunks({ request }).pipe(Stream.runCollect, Effect.flip);

      assert.strictEqual(error.reason._tag, "RunStreamBadStatus");
      assert.strictEqual(error.message, "Failed to reconnect to agent: 401 unauthorized");
      assert.strictEqual(calls.length, 1);
    }));

  it.effect("continues after a joined chunk, and before one that never arrived", () =>
    Effect.gen(function* () {
      const sent = (...chunks: Array<UIMessageChunk>) =>
        Effect.suspend(() => respond(new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""))));
      const { calls, request } = scripted([
        sent({ type: "text-start", id: "1" }, positionChunk(4), { type: "text-delta", id: "1", delta: "one two" }, positionChunk(9)),
        sent({ type: "text-delta", id: "1", delta: " three" }, { type: "finish" }),
      ]);

      const chunks = yield* runChunks({ request }).pipe(Stream.runCollect);

      assert.deepStrictEqual(calls.map((call) => call.startIndex), [0, 5]);
      assert.deepStrictEqual(chunks, [
        { type: "text-start", id: "1" },
        { type: "text-delta", id: "1", delta: "one two" },
        { type: "text-delta", id: "1", delta: " three" },
        { type: "finish" },
      ]);
    }));
});
