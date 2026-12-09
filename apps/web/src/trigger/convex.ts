import { api } from "@autopr/backend/convex/_generated/api";
import { AGENT_PERSISTENCE_GRANT_INVALID } from "@autopr/backend/convex/lib/agentPersistence";
import { fetchAction } from "convex/nextjs";
import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import { ConvexError } from "convex/values";
import { Context, Effect, Layer, Option, Schema } from "effect";

import { actingWithBoat } from "#/lib/boat-credentials";
import { optionalEnv } from "#/lib/workos-client";

export class PersistenceGrantInvalid extends Schema.TaggedError<PersistenceGrantInvalid>()("PersistenceGrantInvalid", {}) {
  override get message() {
    return "The agent run's persistence grant is no longer valid.";
  }
}

export class AgentConvexError extends Schema.TaggedError<AgentConvexError>()("AgentConvexError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const isGrantInvalid = Schema.is(Schema.Struct({ code: Schema.Literal(AGENT_PERSISTENCE_GRANT_INVALID) }));

const failure = (cause: unknown) =>
  cause instanceof ConvexError && isGrantInvalid(cause.data)
    ? new PersistenceGrantInvalid()
    : new AgentConvexError({ message: cause instanceof Error ? cause.message : String(cause), cause });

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
          Effect.tryPromise({ try: () => fetchAction(ref, args, { url }), catch: failure })).pipe(
          Effect.withSpan("AgentConvex.action"),
        ),
    });
  }));
}

interface AgentGrant {
  readonly threadId: string;
  readonly persistenceToken: string;
  readonly assistantMessageId: string;
}

const latestGrants = new Map<string, AgentGrant>();

export const withAgentBoat = (grant: AgentGrant) => {
  latestGrants.set(grant.threadId, grant);
  return actingWithBoat("agent", AgentConvex.use((convex) => Effect.suspend(() =>
    convex.action(api.boatAccounts.accessTokenFromAgent, latestGrants.get(grant.threadId) ?? grant))));
};
