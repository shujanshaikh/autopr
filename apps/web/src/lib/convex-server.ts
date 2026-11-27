import "@tanstack/react-start/server-only";

import { fetchAction, fetchMutation, fetchQuery } from "convex/nextjs";
import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import { Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import type { HttpServerRequest } from "effect/http";

import { optionalEnv, type WorkOSError } from "#/lib/workos-client";
import { type Unauthorized, WorkOSSession } from "#/lib/workos-session";

/** Convex rejected a call, or is not configured. A `ConvexError` the backend raised is the `cause`. */
export class ConvexCallError extends Schema.TaggedError<ConvexCallError>()("ConvexCallError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  static fromCause(cause: unknown) {
    return new ConvexCallError({ message: cause instanceof Error ? cause.message : String(cause), cause });
  }
}

type ConvexCall<Kind extends "query" | "mutation" | "action"> = <Ref extends FunctionReference<Kind>>(
  ref: Ref,
  args: FunctionArgs<Ref>,
) => Effect.Effect<FunctionReturnType<Ref>, ConvexCallError | Unauthorized | WorkOSError, HttpServerRequest.HttpServerRequest>;

/** Calls public Convex functions as the request's signed-in user. */
export class ConvexServer extends Context.Service<ConvexServer, {
  readonly query: ConvexCall<"query">;
  readonly mutation: ConvexCall<"mutation">;
  readonly action: ConvexCall<"action">;
}>()("@autopr/web/lib/convex-server/ConvexServer") {
  static readonly layer = Layer.effect(ConvexServer, Effect.gen(function* () {
    const session = yield* WorkOSSession;
    const configuredUrl = yield* optionalEnv("VITE_CONVEX_URL");
    const url = Option.match(configuredUrl, {
      onNone: () => Effect.fail(new ConvexCallError({ message: "Missing VITE_CONVEX_URL in your web environment" })),
      onSome: Effect.succeed,
    });

    const call = <A>(name: string, run: (options: { token: string; url: string }) => Promise<A>) =>
      Effect.gen(function* () {
        const token = Redacted.value(yield* session.accessToken);
        const options = { token, url: yield* url };
        return yield* Effect.tryPromise({ try: () => run(options), catch: (cause) => ConvexCallError.fromCause(cause) });
      }).pipe(Effect.withSpan(`ConvexServer.${name}`));

    return ConvexServer.of({
      query: (ref, args) => call("query", (options) => fetchQuery(ref, args, options)),
      mutation: (ref, args) => call("mutation", (options) => fetchMutation(ref, args, options)),
      action: (ref, args) => call("action", (options) => fetchAction(ref, args, options)),
    });
  }));
}
