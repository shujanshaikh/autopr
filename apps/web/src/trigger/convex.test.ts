import { it } from "@effect/vitest";
import { ConvexError } from "convex/values";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vite-plus/test";

import { AgentConvexError, PersistenceGrantInvalid, resilientConvexCall } from "./convex";

const flaky = (failures: Array<AgentConvexError | PersistenceGrantInvalid | "hang">) => {
  let calls = 0;
  const call = Effect.suspend(() => {
    const next = failures[calls];
    calls += 1;
    if (next === "hang") return Effect.never;
    return next ? Effect.fail(next) : Effect.succeed("saved");
  });
  return { call, calls: () => calls };
};

const dropped = new AgentConvexError({ message: "fetch failed", cause: new TypeError("fetch failed") });

describe("resilientConvexCall", () => {
  it.effect("retries a dropped or silent call with backoff until Convex answers", () => Effect.gen(function* () {
    const convex = flaky([dropped, "hang", dropped]);
    const fiber = yield* Effect.forkChild(resilientConvexCall(convex.call));
    yield* TestClock.adjust("2 minutes");
    expect(yield* Fiber.join(fiber)).toBe("saved");
    expect(convex.calls()).toBe(4);
  }));

  it.effect("gives up after a few attempts", () => Effect.gen(function* () {
    const convex = flaky(Array.from({ length: 10 }, () => dropped));
    const fiber = yield* Effect.forkChild(Effect.flip(resilientConvexCall(convex.call)));
    yield* TestClock.adjust("5 minutes");
    expect(yield* Fiber.join(fiber)).toBe(dropped);
    expect(convex.calls()).toBe(6);
  }));

  it.effect("does not retry Convex's own answer or a consumed grant", () => Effect.gen(function* () {
    const rejected = new AgentConvexError({ message: "Unauthorized", cause: new ConvexError({ code: "UNAUTHORIZED" }) });
    for (const error of [rejected, new PersistenceGrantInvalid()]) {
      const convex = flaky([error]);
      expect(yield* Effect.flip(resilientConvexCall(convex.call))).toBe(error);
      expect(convex.calls()).toBe(1);
    }
  }));
});
