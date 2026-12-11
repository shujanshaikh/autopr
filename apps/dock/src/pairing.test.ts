import { PAIRING_TTL_MS } from "@autopr/shared/dock";
import { it } from "@effect/vitest";
import { Effect, Fiber, Option, Stream } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vite-plus/test";

import { approval } from "./pairing";
import { Relay } from "./relay";

type Status = { status: "waiting" } | { status: "expired" } | { status: "approved"; accountLabel: string; name: string };

const answers = (...statuses: Status[]) => Effect.provideService(approval("token"), Relay, Relay.of({
  connected: Effect.succeed(true),
  mutation: () => Effect.die("not used"),
  updates: () => Stream.concat(Stream.fromIterable(statuses), Stream.never) as never,
}));

describe("waiting for a pairing code to be approved", () => {
  it.effect("waits as long as the code lives, whatever this machine's clock says", () => Effect.gen(function* () {
    yield* TestClock.setTime(Date.UTC(2040, 0, 1));
    const waiting = yield* Effect.forkChild(answers({ status: "waiting" }));
    yield* TestClock.adjust(PAIRING_TTL_MS - 1_000);
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1_000);
    expect(Option.isNone(yield* Fiber.join(waiting))).toBe(true);
  }));

  it.effect("returns who approved it, and nothing for a code the server dropped", () => Effect.gen(function* () {
    const approved = { status: "approved" as const, accountLabel: "ada", name: "Build box" };
    expect(yield* answers({ status: "waiting" }, approved)).toEqual(Option.some(approved));
    expect(Option.isNone(yield* answers({ status: "expired" }))).toBe(true);
  }));
});
