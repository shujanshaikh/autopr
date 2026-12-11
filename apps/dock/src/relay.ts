import { ConvexClient } from "convex/browser";
import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import { ConvexError } from "convex/values";
import { Cause, Context, Effect, Layer, Predicate, Queue, Schema, Stream } from "effect";

const CLOSE_TIMEOUT = "1 second";

export class RelayError extends Schema.TaggedError<RelayError>()("RelayError", {
  message: Schema.String,
  code: Schema.optional(Schema.String),
}) {
  static fromCause(cause: unknown) {
    const data: unknown = cause instanceof ConvexError ? cause.data : undefined;
    const code = Predicate.hasProperty(data, "code") && Predicate.isString(data.code) ? data.code : undefined;
    return new RelayError({ message: Predicate.isError(cause) ? cause.message : String(cause), code });
  }
}

export class Relay extends Context.Service<Relay, {
  readonly connected: Effect.Effect<boolean>;
  readonly mutation: <Ref extends FunctionReference<"mutation">>(ref: Ref, args: FunctionArgs<Ref>) => Effect.Effect<FunctionReturnType<Ref>, RelayError>;
  readonly updates: <Ref extends FunctionReference<"query">>(ref: Ref, args: FunctionArgs<Ref>) => Stream.Stream<FunctionReturnType<Ref>, RelayError>;
}>()("@autopr/dock/relay/Relay") {
  static readonly layer = (url: string) => Layer.effect(Relay, Effect.gen(function* () {
    const client = yield* Effect.acquireRelease(
      Effect.sync(() => new ConvexClient(url, { logger: false })),
      (open) => Effect.ignore(Effect.timeout(Effect.promise(() => open.close()), CLOSE_TIMEOUT)),
    );
    return Relay.of({
      connected: Effect.sync(() => client.connectionState().isWebSocketConnected),
      mutation: (ref, args) => Effect.tryPromise({ try: () => client.mutation(ref, args), catch: (cause) => RelayError.fromCause(cause) }),
      updates: <Ref extends FunctionReference<"query">>(ref: Ref, args: FunctionArgs<Ref>) =>
        Stream.callback<FunctionReturnType<Ref>, RelayError>((queue) => Effect.acquireRelease(
          Effect.sync(() => client.onUpdate(
            ref,
            args,
            (value) => void Queue.offerUnsafe(queue, value),
            (error) => void Queue.failCauseUnsafe(queue, Cause.fail(RelayError.fromCause(error))),
          )),
          (unsubscribe) => Effect.sync(() => unsubscribe()),
        )),
    });
  }));
}
