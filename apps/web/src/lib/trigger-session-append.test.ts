import { assert, describe, it } from "@effect/vitest";
import { Duration, Effect, Exit, Fiber, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { expect, vi } from "vite-plus/test";

import { appendToTriggerSession, triggerSessionAppendRetryDelay } from "./trigger-session-append";

const appendUrl = "https://api.trigger.dev/realtime/v1/sessions/thread-1/in/append";

/** Appends through `fetcher`, letting the test clock run through every backoff and timeout. */
const append = (fetcher: typeof fetch, options: Partial<Parameters<typeof appendToTriggerSession>[0]> = {}) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(appendToTriggerSession({
      url: appendUrl,
      body: JSON.stringify({ kind: "message" }),
      headers: new Headers(),
      ...options,
    }));
    for (let step = 0; step < 20; step += 1) {
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(500));
    }
    return yield* Fiber.join(fiber);
  }).pipe(
    Effect.provide(FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetcher)))),
  );

const headersOf = (fetcher: ReturnType<typeof vi.fn<typeof fetch>>, call: number) =>
  new Headers(fetcher.mock.calls[call]?.[1]?.headers);

describe("Trigger session append", () => {
  it.effect("retries transient 500 responses with one stable idempotency key", () => Effect.gen(function* () {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: "HTTPError" }, { status: 500 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));

    const response = yield* append(fetcher, { headers: new Headers({ Authorization: "Bearer token" }) });

    assert.strictEqual(response.status, 200);
    assert.strictEqual(fetcher.mock.calls.length, 2);
    assert.isTrue(Boolean(headersOf(fetcher, 0).get("X-Part-Id")));
    assert.strictEqual(headersOf(fetcher, 1).get("X-Part-Id"), headersOf(fetcher, 0).get("X-Part-Id"));
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ redirect: "error" });
  }));

  it.effect("preserves the transport idempotency key across retries", () => Effect.gen(function* () {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    yield* append(fetcher, { body: JSON.stringify({ kind: "stop" }), headers: new Headers({ "X-Part-Id": "browser-send-id" }) });

    for (let call = 0; call < fetcher.mock.calls.length; call += 1) {
      assert.strictEqual(headersOf(fetcher, call).get("X-Part-Id"), "browser-send-id");
    }
  }));

  it.effect("does not retry permanent client errors", () => Effect.gen(function* () {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: "Session is closed" }, { status: 409 }));

    const response = yield* append(fetcher);

    assert.strictEqual(response.status, 409);
    assert.strictEqual(fetcher.mock.calls.length, 1);
  }));

  it.effect("returns the final response after a bounded number of retries", () => Effect.gen(function* () {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 500 }));

    const response = yield* append(fetcher);

    assert.strictEqual(response.status, 500);
    assert.strictEqual(fetcher.mock.calls.length, 4);
  }));

  it("caps its exponential backoff", () => {
    expect([0, 1, 2, 3, 10].map((attempt) => Duration.toMillis(triggerSessionAppendRetryDelay(attempt)))).toEqual([
      200,
      400,
      800,
      1_000,
      1_000,
    ]);
  });

  it.effect("rejects non-HTTPS and mismatched append origins before sending credentials", () => Effect.gen(function* () {
    const fetcher = vi.fn<typeof fetch>();
    const headers = new Headers({ Authorization: "Bearer token" });

    const insecure = yield* Effect.flip(append(fetcher, { url: appendUrl.replace("https:", "http:"), headers }));
    assert.include(insecure.message, "require HTTPS");
    const foreign = yield* Effect.flip(append(fetcher, {
      url: "https://attacker.example/realtime/v1/sessions/thread-1/in/append",
      trustedOrigin: "https://api.trigger.dev",
      headers,
    }));
    assert.include(foreign.message, "does not match");
    assert.strictEqual(fetcher.mock.calls.length, 0);
  }));

  it.effect("times out and retries a stalled append attempt", () => Effect.gen(function* () {
    const fetcher = vi.fn<typeof fetch>((_input, init) => new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      if (fetcher.mock.calls.length === 2) resolve(new Response(null, { status: 200 }));
    }));

    const response = yield* append(fetcher, { attemptTimeout: Duration.millis(5) });

    assert.strictEqual(response.status, 200);
    assert.strictEqual(fetcher.mock.calls.length, 2);
  }));

  it.effect("stops retrying once the browser request that proxies it disconnects", () => Effect.gen(function* () {
    const controller = new AbortController();
    const fetcher = vi.fn<typeof fetch>(async () => {
      controller.abort();
      return new Response(null, { status: 500 });
    });

    const exit = yield* Effect.exit(append(fetcher, { signal: controller.signal }));

    assert.isTrue(Exit.hasInterrupts(exit));
    assert.strictEqual(fetcher.mock.calls.length, 1);
  }));
});
