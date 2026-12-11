import { vi } from "vite-plus/test";

type Watch = { readonly answer: (state: unknown) => void; readonly fail: (error: Error) => void };

const watches = vi.hoisted(() => new Set<Watch>());
vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("#/lib/server-token", async () => {
  const { Effect, Redacted } = await import("effect");
  return { signServerToken: () => Effect.succeed(Redacted.make("token")) };
});
vi.mock("convex/browser", () => ({
  ConvexClient: class {
    setAuth() {}
    async close() {}
    onUpdate(_query: unknown, _args: unknown, answer: Watch["answer"], fail: Watch["fail"]) {
      const watch = { answer, fail };
      watches.add(watch);
      return () => watches.delete(watch);
    }
  },
}));

import { DockLink } from "@autopr/agent/sandbox";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Option } from "effect";

import { DockSocketLayer } from "./dock-relay-server";

const idle = { status: "running", online: true, chunks: [], more: false };

const read = Effect.gen(function* () {
  const relay = Option.getOrThrow(yield* DockLink);
  const reading = yield* Effect.forkChild(relay.next({ callId: "call-1", after: -1 }));
  yield* Effect.promise(() => vi.waitFor(() => assert.strictEqual(watches.size, 1)));
  return { reading, watch: [...watches][0]! };
});

describe("reading a call over the socket", () => {
  it.live("stops watching once there is news, an error or an abort", () => {
    vi.stubEnv("VITE_CONVEX_URL", "https://convex.invalid");
    return Effect.gen(function* () {
      const answered = yield* read;
      answered.watch.answer(idle);
      assert.strictEqual(watches.size, 1);
      answered.watch.answer({ ...idle, status: "done" });
      assert.strictEqual((yield* Fiber.join(answered.reading))?.status, "done");
      assert.strictEqual(watches.size, 0);

      const failed = yield* read;
      failed.watch.fail(new Error("Server Error"));
      assert.strictEqual((yield* Effect.flip(Fiber.join(failed.reading))).message, "Server Error");
      assert.strictEqual(watches.size, 0);

      const aborted = yield* read;
      yield* Fiber.interrupt(aborted.reading);
      assert.strictEqual(watches.size, 0);
    }).pipe(Effect.provide(DockSocketLayer), Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });
});
