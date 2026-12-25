import { assert, describe, it } from "@effect/vitest";
import type { UIMessageChunk } from "ai";
import { Deferred, Effect, Fiber, Layer, Option, Stream } from "effect";
import { expect, vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { isTriggerRunVisibilityPending, type TriggerAgentRun, TriggerRuns } from "./trigger-agent-run-server";
import { ensureTerminalRunFinishes } from "./trigger-agent-stream-server";

const runsLayer = (run: Partial<TriggerAgentRun> | null, retrieved: Array<string> = []) =>
  Layer.succeed(TriggerRuns, TriggerRuns.of({
    retrieve: (runId) => Effect.sync(() => {
      retrieved.push(runId);
      return Option.fromNullOr(run as TriggerAgentRun | null);
    }),
    cancel: () => Effect.void,
  }));

describe("Trigger agent stream settlement", () => {
  it("keeps a newly started run attached while Trigger read visibility catches up", () => {
    const now = Date.parse("2026-08-23T12:00:00Z");

    expect(isTriggerRunVisibilityPending({ run: { status: "running", runId: "run-new", assistantMessageId: "assistant-1" }, updatedAt: now - 5_000 }, "run-new", now)).toBe(true);
    expect(isTriggerRunVisibilityPending({ run: { status: "running", runId: "run-new", assistantMessageId: "assistant-1" }, updatedAt: now - 30_000 }, "run-new", now)).toBe(false);
    expect(isTriggerRunVisibilityPending({ run: { status: "running", runId: "run-other", assistantMessageId: "assistant-1" }, updatedAt: now }, "run-new", now)).toBe(false);
  });

  it.effect("emits finish before settling and closes even when the upstream stays open", () => Effect.gen(function* () {
    const events: Array<string> = [];
    const upstreamClosed = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const settled: Array<TriggerAgentRun | null> = [];
    const finish: UIMessageChunk = { type: "finish", messageMetadata: { usage: { totalTokens: 3 } } };
    const upstream = Stream.concat(Stream.make(finish), Stream.never).pipe(
      Stream.ensuring(Deferred.succeed(upstreamClosed, undefined)),
    );

    const output = ensureTerminalRunFinishes(upstream, "run-1", (run) => Effect.gen(function* () {
      settled.push(run);
      yield* Deferred.await(release);
      events.push("settled");
    }));
    const collecting = yield* Effect.forkChild(output.pipe(
      Stream.tap((chunk) => Effect.sync(() => events.push(chunk.type))),
      Stream.runCollect,
    ));

    yield* Deferred.await(upstreamClosed);
    assert.deepStrictEqual(events, ["finish"]);
    yield* Deferred.succeed(release, undefined);
    assert.deepStrictEqual(yield* Fiber.join(collecting), [finish]);
    assert.deepStrictEqual(events, ["finish", "settled"]);
    assert.deepStrictEqual(settled, [null]);
  }).pipe(Effect.provide(runsLayer(null))));

  it.effect("synthesizes finish and settles when a completed run omitted it", () => {
    const terminalRun = { isCompleted: true } as TriggerAgentRun;
    const retrieved: Array<string> = [];
    const settled: Array<TriggerAgentRun | null> = [];
    return Effect.gen(function* () {
      const chunks = yield* Stream.runCollect(ensureTerminalRunFinishes(Stream.empty, "run-2", (run) =>
        Effect.sync(() => settled.push(run))));
      assert.deepStrictEqual(chunks, [{ type: "finish" }]);
      assert.deepStrictEqual(retrieved, ["run-2"]);
      assert.deepStrictEqual(settled, [terminalRun]);
    }).pipe(Effect.provide(runsLayer(terminalRun, retrieved)));
  });

  it.effect("keeps a timed-out stream open when its run is still active", () => {
    const settled: Array<TriggerAgentRun | null> = [];
    return Effect.gen(function* () {
      const chunks = yield* Stream.runCollect(ensureTerminalRunFinishes(Stream.empty, "run-3", (run) =>
        Effect.sync(() => settled.push(run))));
      assert.deepStrictEqual(chunks, []);
      assert.deepStrictEqual(settled, []);
    }).pipe(Effect.provide(runsLayer({ isCompleted: false })));
  });
});
