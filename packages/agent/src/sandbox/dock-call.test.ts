import { assert, describe, it } from "@effect/vitest";
import { dockSandboxId } from "@autopr/shared/dock";
import { Effect, Exit, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";

import { callDock } from "./dock-call";
import type { DockRelay } from "./dock-link";

const stalledRelay = () => {
  const cancelled: string[] = [];
  const relay: DockRelay = {
    connection: () => Effect.never,
    send: () => Effect.never,
    next: () => Effect.never,
    cancel: ({ callId }) => Effect.andThen(Effect.sync(() => cancelled.push(callId)), Effect.never),
  };
  return { cancelled, relay };
};

const removeFile = (relay: DockRelay, timeoutMs: number) => callDock(
  { relay, sandboxId: dockSandboxId("device-1", "thread-1"), name: "Build box", onLost: Option.none() },
  { op: "remove", path: "/tmp/file", recursive: false },
  { timeoutMs },
);

describe("a command when the connection to Convex stalls", () => {
  it.effect("gives up after its time limit", () => Effect.gen(function* () {
    const { cancelled, relay } = stalledRelay();
    const call = yield* Effect.forkChild(removeFile(relay, 1_000), { startImmediately: true });
    yield* TestClock.adjust("5 minutes");
    assert.strictEqual(cancelled.length, 1);
    assert.isTrue(Exit.isFailure(call.pollUnsafe() ?? Exit.void));
  }));

  it.effect("still asks the device to stop when the caller aborts, without waiting for the answer forever", () => Effect.gen(function* () {
    const { cancelled, relay } = stalledRelay();
    const call = yield* Effect.forkChild(removeFile(relay, 60_000), { startImmediately: true });
    call.interruptUnsafe();
    yield* TestClock.adjust("1 second");
    assert.strictEqual(cancelled.length, 1);
    yield* TestClock.adjust("10 seconds");
    assert.isDefined(call.pollUnsafe());
    yield* Fiber.await(call);
  }));
});

describe("a command the device answered with an error", () => {
  it.effect("does not ask the device to stop it", () => Effect.gen(function* () {
    const { cancelled, relay } = stalledRelay();
    const error = yield* Effect.flip(removeFile({
      ...relay,
      send: () => Effect.void,
      next: () => Effect.succeed({ status: "done", online: true, chunks: [], more: false, error: { code: "file_not_found", message: "No file." } }),
      cancel: ({ callId }) => Effect.sync(() => cancelled.push(callId)),
    }, 60_000));
    assert.strictEqual(error.code, "file_not_found");
    assert.deepStrictEqual(cancelled, []);
  }));
});
