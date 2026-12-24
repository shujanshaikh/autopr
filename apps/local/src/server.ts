import { Duration, Effect, FiberMap, FiberSet, PubSub, Schema } from "effect";

import { Api, UnknownRequest } from "./api";
import { Store, type Topic } from "./store";

const Request = Schema.fromJsonString(Schema.Union([
  Schema.Struct({ id: Schema.Finite, call: Schema.String, args: Schema.Unknown }),
  Schema.Struct({ id: Schema.Finite, http: Schema.String, path: Schema.String, body: Schema.optional(Schema.Unknown) }),
  Schema.Struct({ follow: Schema.Finite, name: Schema.String, args: Schema.Unknown }),
  Schema.Struct({ run: Schema.Finite, threadId: Schema.String, runId: Schema.String }),
  Schema.Struct({ stop: Schema.Finite }),
]));

const SETTLES_WITHIN = Duration.millis(8);
const BATCH_EVERY = Duration.millis(16);
const UNREADABLE = "Autopr could not read that request.";

export type Reply =
  | { readonly id: number; readonly ok: unknown }
  | { readonly id: number; readonly error: string }
  | { readonly sub: number; readonly value: unknown }
  | { readonly sub: number; readonly error: string }
  | { readonly sub: number; readonly chunks: readonly unknown[]; readonly ended: boolean };

const messageOf = (error: unknown) => {
  if (Schema.isSchemaError(error)) return UNREADABLE;
  return error instanceof Error && error.message ? error.message : "Something went wrong on this computer.";
};

export const makeServer = Effect.fnUntraced(function* (reply: (message: Reply) => void) {
  const api = yield* Api;
  const store = yield* Store;
  const requests = yield* FiberSet.make<void>();
  const subscriptions = yield* FiberMap.make<number>();

  const answer = <E>(id: number, work: Effect.Effect<unknown, E>) => work.pipe(
    Effect.map((ok): Reply => ({ id, ok: ok ?? null })),
    Effect.catch((error) => Effect.as(
      error instanceof UnknownRequest || Schema.isSchemaError(error) ? Effect.logWarning(`Request ${id} failed`, error) : Effect.void,
      { id, error: messageOf(error) } satisfies Reply,
    )),
    Effect.catchCause((cause) => Effect.as(Effect.logError("A request crashed", cause), { id, error: messageOf(undefined) } satisfies Reply)),
    Effect.map(reply),
  );

  const follow = Effect.fnUntraced(function* (sub: number, name: string, args: unknown) {
    const { topics, read } = yield* api.query(name);
    const wanted = new Set<Topic>(topics(args));
    const changes = yield* store.subscribe;
    let last: string | undefined;
    while (true) {
      const value = yield* read(args);
      const text = JSON.stringify(value ?? null);
      if (text !== last) reply({ sub, value: value ?? null });
      last = text;
      while (!wanted.has(yield* PubSub.take(changes)));
      yield* Effect.sleep(SETTLES_WITHIN);
      yield* PubSub.takeUpTo(changes, Number.POSITIVE_INFINITY);
    }
  }, Effect.scoped);

  const watchRun = Effect.fnUntraced(function* (sub: number, threadId: string, runId: string) {
    const log = api.log(threadId, runId);
    let from = 0;
    while (log) {
      const { chunks, ended } = log.read(from);
      from += chunks.length;
      if (chunks.length > 0 || ended) reply({ sub, chunks, ended });
      if (ended) return;
      yield* Effect.sleep(BATCH_EVERY);
      yield* Effect.callback<void>((resume) => {
        const ready = log.read(from);
        if (ready.chunks.length > 0 || ready.ended) return resume(Effect.void);
        const forget = log.listen(() => resume(Effect.void));
        return Effect.sync(forget);
      });
    }
    reply({ sub, chunks: [], ended: true });
  });

  const subscribe = <E>(sub: number, work: Effect.Effect<void, E>) => FiberMap.run(subscriptions, sub, work.pipe(
    Effect.catch((error) => Effect.sync(() => reply({ sub, error: messageOf(error) }))),
    Effect.catchCause((cause) => Effect.logError("A subscription stopped", cause)),
  ));

  const handle = Effect.fnUntraced(function* (line: string) {
    const request = yield* Schema.decodeUnknownEffect(Request)(line);
    if ("call" in request) yield* FiberSet.run(requests, answer(request.id, api.call(request.call, request.args)));
    else if ("http" in request) yield* FiberSet.run(requests, answer(request.id, api.http(request.http, request.path, request.body)));
    else if ("follow" in request) yield* subscribe(request.follow, follow(request.follow, request.name, request.args));
    else if ("run" in request) yield* subscribe(request.run, watchRun(request.run, request.threadId, request.runId));
    else yield* FiberMap.remove(subscriptions, request.stop);
  }, Effect.catch((error) => Effect.logWarning("Skipped a request", error)));

  return { handle };
});
