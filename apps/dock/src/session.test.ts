import { createServer } from "node:net";
import { join } from "node:path";

import type { DockOp } from "@autopr/shared/dock";
import { it } from "@effect/vitest";
import { type FunctionReference, getFunctionName } from "convex/server";
import { Deferred, Effect, Fiber, Layer, Queue, Scope, Stream } from "effect";
import { describe, expect } from "vite-plus/test";

import { dockLayer, tempFolder } from "./device.test-helper";
import { UserError } from "./errors";
import { fromNative } from "./paths";
import { Relay, RelayError } from "./relay";
import { runSession } from "./session";

type Args = { readonly callId: string; readonly [name: string]: unknown };
type Reply = (args: Args) => Effect.Effect<unknown, RelayError>;
type Inbox = { readonly status: "ready"; readonly name: string; readonly open: string[]; readonly cancelled: string[] };

const exec = (command: string) => Effect.sync(() => ({
  op: JSON.stringify({ op: "exec", command, cwd: fromNative(process.cwd()), env: {}, timeoutMs: 20_000 } satisfies DockOp),
  input: [],
}));

const connectedSession = Effect.fnUntraced(function* (replies: Record<string, Reply>, onReady: Effect.Effect<void, UserError> = Effect.void) {
  const root = yield* tempFolder;
  const inbox = yield* Queue.unbounded<Inbox>();
  const sent: string[] = [];
  const answers: Record<string, Reply> = {
    "dock:hello": () => Effect.succeed({ status: "ready", name: "Build box", accountLabel: "Account" }),
    ...replies,
  };
  const relay = Relay.of({
    connected: () => true,
    mutation: (ref, args) => Effect.suspend(() => {
      const name = getFunctionName(ref as FunctionReference<"mutation">);
      sent.push(name);
      return (answers[name]?.(args as unknown as Args) ?? Effect.succeed(null)) as Effect.Effect<never, RelayError>;
    }),
    updates: () => Stream.fromQueue(inbox) as unknown as Stream.Stream<never, RelayError>,
  });
  const session = yield* runSession({ token: "token", folders: [], onReady: () => onReady }).pipe(
    Effect.provideService(Relay, relay),
    Effect.provide(dockLayer(join(root, "dock"))),
    Effect.forkScoped,
  );
  const show = (open: string[], cancelled: string[] = []) => Queue.offer(inbox, { status: "ready", name: "Build box", open, cancelled });
  return { session, sent, show };
});

describe("a dock session", () => {
  it.live("says goodbye before it ends its commands, so they count as lost and not as cancelled", () => Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const { session, sent, show } = yield* connectedSession({
      "dock:claim": () => exec("echo started; sleep 20"),
      "dock:emit": () => Deferred.succeed(started, undefined),
    });
    yield* show(["call-1"]);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(session);
    expect(sent.filter((name) => name === "dock:goodbye" || name === "dock:finish")).toEqual(["dock:goodbye", "dock:finish"]);
  }), 20_000);

  it.live("says goodbye when it stops on an error", () => Effect.gen(function* () {
    const { session, sent } = yield* connectedSession({}, Effect.fail(new UserError({ message: "The disk is full." })));
    expect(yield* Effect.flip(Fiber.join(session))).toMatchObject({ message: "The disk is full." });
    expect(sent).toContain("dock:goodbye");
  }), 20_000);

  it.live("starts a new command while a cancelled one is still being stopped", () => Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const claimed = yield* Deferred.make<void>();
    const finished: string[] = [];
    const { show } = yield* connectedSession({
      "dock:claim": ({ callId }) => callId === "stubborn"
        ? exec("trap '' TERM; echo started; while true; do sleep 0.1; done")
        : Effect.andThen(Deferred.succeed(claimed, undefined), exec("true")),
      "dock:emit": () => Deferred.succeed(started, undefined),
      "dock:finish": ({ callId }) => Effect.andThen(Effect.sleep(callId === "stubborn" ? "1 second" : "0 millis"), Effect.sync(() => finished.push(callId))),
    });
    yield* show(["stubborn"]);
    yield* Deferred.await(started);
    yield* show(["next"], ["stubborn"]);
    yield* Deferred.await(claimed);
    expect(finished).toEqual([]);
  }), 20_000);

  it.live("claims and finishes a call after Convex failed once", () => Effect.gen(function* () {
    const failed = new Set<string>();
    const failsOnce = (name: string, reply: Reply): Reply => (args) => Effect.suspend(() => {
      if (failed.has(name)) return reply(args);
      failed.add(name);
      return Effect.fail(new RelayError({ message: "Try again later." }));
    });
    const finished = yield* Deferred.make<Args>();
    const { show } = yield* connectedSession({
      "dock:claim": failsOnce("claim", () => exec("echo done")),
      "dock:finish": failsOnce("finish", (args) => Deferred.succeed(finished, args)),
    });
    yield* show(["call-1"]);
    expect(yield* Deferred.await(finished).pipe(Effect.timeout("10 seconds"))).toMatchObject({ callId: "call-1", result: expect.stringContaining("\"exitCode\":0") });
  }), 20_000);
});

describe("the connection to Convex", () => {
  it.live("closes when the other side never answers", () => Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createServer>>((resume) => {
        const listening = createServer((socket) => void socket.on("error", () => undefined)).listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
      }),
      (open) => Effect.sync(() => open.close()),
    );
    const address = server.address();
    const port = typeof address === "object" ? address?.port : undefined;
    const scope = yield* Scope.make();
    yield* Layer.buildWithScope(Relay.layer(`http://127.0.0.1:${port}`), scope);
    yield* Effect.sleep("200 millis");
    yield* Scope.close(scope, yield* Effect.exit(Effect.void)).pipe(Effect.timeout("5 seconds"));
  }), 20_000);
});
