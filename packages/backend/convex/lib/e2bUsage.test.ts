import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { fakeHttpClient, testConfig } from "./effect.test-helper";
import { E2BLifecycleEvents, mergeE2BExecutions } from "./e2bUsage";

const rawEvent = {
  id: "event-1", type: "sandbox.lifecycle.paused", timestamp: "2026-09-06T00:01:00Z",
  sandbox_id: "sandbox-1", sandbox_execution_id: "run-1",
  event_data: { execution: {
    started_at: "2026-09-06T00:00:00Z", vcpu_count: 2, memory_mb: 512, execution_time: 60_000,
  } },
};

const listEvents = (respond: (url: URL) => Response, env: Record<string, string> = { E2B_API_KEY: "test-key" }) =>
  E2BLifecycleEvents.use((events) => events.list("sandbox-1")).pipe(
    Effect.provide(E2BLifecycleEvents.layer.pipe(Layer.provide(Layer.merge(fakeHttpClient(respond), testConfig(env))))),
  );

describe("E2B lifecycle API adapter", () => {
  it.effect("paginates the documented endpoint and normalizes both payload versions", () => Effect.gen(function* () {
    const urls: URL[] = [];
    const pages = [
      Array.from({ length: 100 }, (_, index) => ({ ...rawEvent, id: `event-${index}` })),
      [{
        id: "v1", type: "sandbox.lifecycle.killed", timestamp: "2026-09-06T00:02:00Z",
        sandboxId: "sandbox-1", sandboxExecutionId: "run-1", eventData: null,
      }],
    ];
    const events = yield* listEvents((url) => {
      urls.push(url);
      return Response.json(pages[urls.length - 1]);
    });

    expect(events).toHaveLength(101);
    expect(urls).toHaveLength(2);
    expect(urls[1]!.origin).toBe("https://api.e2b.app");
    expect(urls[1]!.pathname).toBe("/events/sandboxes/sandbox-1");
    expect(urls[1]!.searchParams.get("offset")).toBe("100");
    expect(urls[1]!.searchParams.get("orderAsc")).toBe("true");
    expect(urls[1]!.searchParams.getAll("types")).toHaveLength(4);
    const executions = mergeE2BExecutions([], events);
    expect(executions).toHaveLength(1);
    expect(executions[0]?.runningMs).toBe(60_000);
  }));

  it.effect("sends the API key", () => Effect.gen(function* () {
    const keys: Array<string | undefined> = [];
    yield* E2BLifecycleEvents.use((events) => events.list("sandbox-1")).pipe(
      Effect.provide(E2BLifecycleEvents.layer.pipe(Layer.provide(Layer.merge(
        fakeHttpClient((_, request) => {
          keys.push(request.headers["x-api-key"]);
          return Response.json([]);
        }),
        testConfig({ E2B_API_KEY: "test-key" }),
      )))),
    );
    expect(keys).toEqual(["test-key"]);
  }));

  it.effect.each([401, 404, 429, 500])("does not turn an events API %s into zero usage", (status) => Effect.gen(function* () {
    const error = yield* Effect.flip(listEvents(() => new Response(null, { status })));
    expect(error.message).toContain(`(${status})`);
  }));

  it.effect("rejects malformed or unrelated provider payloads", () => Effect.gen(function* () {
    const unrelated = yield* Effect.flip(listEvents(() => Response.json([{ ...rawEvent, sandbox_id: "another-sandbox" }])));
    expect(unrelated.message).toContain("unexpected sandbox");
    const malformed = yield* Effect.flip(listEvents(() => Response.json([{ ...rawEvent, timestamp: "not-a-date" }])));
    expect(malformed.message).toContain("invalid lifecycle page");
  }));

  it.effect("fails without an API key instead of reporting no usage", () => Effect.gen(function* () {
    const error = yield* Effect.flip(listEvents(() => Response.json([]), {}));
    expect(error.message).toBe("E2B_API_KEY is required for sandbox usage tracking.");
  }));
});
