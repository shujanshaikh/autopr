import { assert, describe, it } from "@effect/vitest";
import { Clock, Effect, Stream } from "effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { runChunks } from "./run-stream";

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
});
