import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";

import { BoatApi } from "../sandbox/boat";
import { harnessEvents } from "./harness";

function boat(lines: () => Stream.Stream<unknown>) {
  let connections = 0;
  const layer = Layer.succeed(BoatApi, BoatApi.of({
    request: () => Effect.die("unused"),
    lines: () => {
      connections += 1;
      return lines();
    },
  } as never));
  return { layer, connections: () => connections };
}

const delta = { type: "text_delta", messageId: "m1", offset: 0, text: "Hello" };

describe("harnessEvents", () => {
  it.effect("gives up after a bounded number of failed connections even when each replays events first", () => {
    const api = boat(() => Stream.make(delta, { type: "error", message: "stream broke" }));
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.flip(Stream.runDrain(harnessEvents("sandbox-1", "prompt-1"))));
      for (let tick = 0; tick < 60; tick += 1) yield* TestClock.adjust("10 seconds");
      const error = yield* Fiber.join(fiber);
      expect(error.message).toBe("stream broke");
      expect(api.connections()).toBe(30);
    }).pipe(Effect.provide(api.layer));
  });

  it.effect("reconnects after a clean close and ends at done", () => {
    let call = 0;
    const api = boat(() => {
      call += 1;
      return call === 1 ? Stream.make(delta) : Stream.make(delta, { type: "done", promptRun: { status: "finished" } });
    });
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Stream.runCollect(harnessEvents("sandbox-1", "prompt-1")));
      yield* TestClock.adjust("2 seconds");
      const lines = yield* Fiber.join(fiber);
      expect(Array.from(lines).map((line) => line.type)).toEqual(["text_delta", "text_delta", "done"]);
      expect(api.connections()).toBe(2);
    }).pipe(Effect.provide(api.layer));
  });

  it.effect("gives up on a stream that keeps closing without sending anything", () => {
    const api = boat(() => Stream.empty);
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.flip(Stream.runDrain(harnessEvents("sandbox-1", "prompt-1"))));
      for (let tick = 0; tick < 60; tick += 1) yield* TestClock.adjust("10 seconds");
      const error = yield* Fiber.join(fiber);
      expect(error.message).toContain("kept closing without sending any events");
      expect(api.connections()).toBe(30);
    }).pipe(Effect.provide(api.layer));
  });
});
