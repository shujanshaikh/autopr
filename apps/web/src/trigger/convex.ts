import { AGENT_PERSISTENCE_GRANT_INVALID } from "@autopr/backend/convex/lib/agentPersistence";
import { fetchAction } from "convex/nextjs";
import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import { ConvexError } from "convex/values";
import { Context, Duration, Effect, Layer, Option, Schedule, Schema } from "effect";

import { optionalEnv } from "#/lib/workos-client";

export class PersistenceGrantInvalid extends Schema.TaggedError<PersistenceGrantInvalid>()("PersistenceGrantInvalid", {}) {
  override get message() {
    return "The agent run's persistence grant is no longer valid.";
  }
}

export class AgentConvexError extends Schema.TaggedError<AgentConvexError>()("AgentConvexError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  get transient() {
    return !(this.cause instanceof ConvexError);
  }
}

const isGrantInvalid = Schema.is(Schema.Struct({ code: Schema.Literal(AGENT_PERSISTENCE_GRANT_INVALID) }));

const failure = (cause: unknown) =>
  cause instanceof ConvexError && isGrantInvalid(cause.data)
    ? new PersistenceGrantInvalid()
    : new AgentConvexError({ message: cause instanceof Error ? cause.message : String(cause), cause });

const CALL_TIMEOUT = Duration.seconds(30);
const CALL_RETRIES = 5;

export const resilientConvexCall = <A>(call: Effect.Effect<A, AgentConvexError | PersistenceGrantInvalid>) =>
  call.pipe(
    Effect.timeoutOrElse({
      duration: CALL_TIMEOUT,
      orElse: () => Effect.fail(new AgentConvexError({ message: "Convex did not answer within 30 seconds." })),
    }),
    Effect.retry({
      while: (error) => error._tag === "AgentConvexError" && error.transient,
      times: CALL_RETRIES,
      schedule: Schedule.exponential("500 millis").pipe(Schedule.jittered),
    }),
  );

export class AgentConvex extends Context.Service<AgentConvex, {
  action<Ref extends FunctionReference<"action">>(
    ref: Ref,
    args: FunctionArgs<Ref>,
  ): Effect.Effect<FunctionReturnType<Ref>, AgentConvexError | PersistenceGrantInvalid>;
}>()("@autopr/web/trigger/convex/AgentConvex") {
  static readonly layer = Layer.effect(AgentConvex, Effect.gen(function* () {
    const url = Option.match(yield* optionalEnv("VITE_CONVEX_URL"), {
      onNone: () => Effect.fail(new AgentConvexError({ message: "Missing VITE_CONVEX_URL in the Trigger.dev environment" })),
      onSome: Effect.succeed,
    });
    return AgentConvex.of({
      action: (ref, args) =>
        Effect.flatMap(url, (url) =>
          resilientConvexCall(Effect.tryPromise({ try: () => fetchAction(ref, args, { url }), catch: failure }))).pipe(
          Effect.withSpan("AgentConvex.action"),
        ),
    });
  }));
}
