import "@tanstack/react-start/server-only";

import { type DockCallState, DockLink, type DockRelay, DockRelayError, hasNews, pollNext } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { AUTOPR_SERVER_SUBJECT } from "@autopr/backend/convex/lib/serverIdentity";
import { ConvexClient } from "convex/browser";
import { fetchMutation, fetchQuery } from "convex/nextjs";
import { ConvexError } from "convex/values";
import { Context, Deferred, Effect, Layer, Option, Predicate, RcRef, Redacted, Schedule } from "effect";

import { ConvexCallError } from "#/lib/convex-server";
import { signServerToken } from "#/lib/server-token";
import { optionalEnv } from "#/lib/workos-client";

const TOKEN_REUSE = "3 minutes";
const SOCKET_IDLE = "1 minute";

type CallOptions = { readonly token: string; readonly url: string };

const relayError = (cause: unknown) => {
  const data: unknown = cause instanceof ConvexError ? cause.data : undefined;
  const code = Predicate.hasProperty(data, "code") && Predicate.isString(data.code) ? data.code : undefined;
  const told = Predicate.hasProperty(data, "message") && Predicate.isString(data.message) ? data.message : undefined;
  return new DockRelayError({ message: told ?? (Predicate.isError(cause) ? cause.message : String(cause)), code, cause });
};

const serverOptions = Effect.gen(function* () {
  const url = Option.getOrUndefined(yield* optionalEnv("VITE_CONVEX_URL"));
  if (!url) return yield* new ConvexCallError({ message: "Missing VITE_CONVEX_URL in your web environment" });
  return { token: Redacted.value(yield* signServerToken(AUTOPR_SERVER_SUBJECT)), url } satisfies CallOptions;
}).pipe(Effect.mapError(relayError));

export class DockServer extends Context.Service<DockServer, {
  readonly call: <A>(run: (options: CallOptions) => Promise<A>) => Effect.Effect<A, DockRelayError>;
}>()("@autopr/web/lib/dock-relay-server/DockServer") {
  static readonly layer = Layer.effect(DockServer, Effect.gen(function* () {
    const options = yield* Effect.cachedWithTTL(serverOptions, TOKEN_REUSE);
    return DockServer.of({
      call: (run) => Effect.flatMap(options, (ready) => Effect.tryPromise({ try: () => run(ready), catch: relayError })),
    });
  }));
}

const relay = ({ call }: DockServer["Service"], next: DockRelay["next"]): DockRelay => ({
  connection: (args) => call((options) => fetchQuery(api.dock.deviceConnection, args, options)),
  send: (args) => call((options) => fetchMutation(api.dock.sendCall, args, options)),
  next,
  cancel: (args) => call((options) => fetchMutation(api.dock.cancelCall, args, options)),
});

export const DockRelayLayer = Layer.effect(DockLink, Effect.map(Effect.service(DockServer), (server) =>
  Option.some(relay(server, pollNext((args) => server.call((options) => fetchQuery(api.dock.readCall, args, options))))),
)).pipe(Layer.provideMerge(DockServer.layer));

const openSocket = Effect.acquireRelease(
  Effect.map(serverOptions, ({ url }) => {
    const client = new ConvexClient(url, { logger: false });
    client.setAuth(() => Effect.runPromise(Effect.map(serverOptions, ({ token }) => token)));
    return client;
  }),
  (client) => Effect.promise(() => client.close()),
);

const watchNext = Effect.fnUntraced(function* (client: ConvexClient, args: Parameters<DockRelay["next"]>[0]) {
  const news = yield* Deferred.make<DockCallState | null, DockRelayError>();
  yield* Effect.acquireRelease(
    Effect.sync(() => client.onUpdate(
      api.dock.readCall,
      args,
      (state) => {
        if (hasNews(state)) Deferred.doneUnsafe(news, Effect.succeed(state));
      },
      (error) => Deferred.doneUnsafe(news, Effect.fail(relayError(error))),
    )),
    (unsubscribe) => Effect.sync(() => unsubscribe()),
  );
  return yield* Deferred.await(news);
});

export const DockSocketLayer = Layer.effect(DockLink, Effect.gen(function* () {
  const server = yield* DockServer;
  const socket = yield* RcRef.make({ acquire: openSocket, idleTimeToLive: SOCKET_IDLE });
  return Option.some(relay(server, (args) =>
    Effect.scoped(Effect.flatMap(RcRef.get(socket), (client) => watchNext(client, args)))));
})).pipe(Layer.provideMerge(DockServer.layer));

export const waitForDevice = (args: { sandboxId: string; runId: string; url: string }) =>
  DockServer.use(({ call }) => call((options) => fetchMutation(api.dock.waitForDevice, args, options))).pipe(
    Effect.retry({ times: 5, schedule: Schedule.exponential("250 millis"), while: (error) => !error.code }),
  );
