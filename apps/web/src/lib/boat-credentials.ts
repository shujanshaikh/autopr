import { SandboxError, SandboxProviderFailure, withBoatCredentials, type BoatAccessToken } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { Effect, Option } from "effect";

import { ConvexServer } from "#/lib/convex-server";

export type BoatTokenOrigin = "session" | "agent";

const boatTokenSource = <E>(origin: BoatTokenOrigin, request: Effect.Effect<BoatAccessToken | null, E>) => request.pipe(
  Effect.map(Option.fromNullishOr),
  Effect.tap((token) => Effect.annotateCurrentSpan("boat.connected", Option.isSome(token))),
  Effect.mapError((error) => new SandboxError({
    reason: new SandboxProviderFailure({ message: error instanceof Error ? error.message : String(error), cause: error }),
  })),
  Effect.withSpan("BoatCredentials.token", { attributes: { "boat.token_origin": origin } }),
);

export const actingWithBoat = <R>(origin: BoatTokenOrigin, request: Effect.Effect<BoatAccessToken | null, unknown, R>) =>
  <A, E, RE>(effect: Effect.Effect<A, E, RE>) => Effect.gen(function* () {
    const context = yield* Effect.context<R>();
    return yield* effect.pipe(withBoatCredentials(boatTokenSource(origin, request.pipe(Effect.provideContext(context)))));
  });

export const withSessionBoat = actingWithBoat("session", ConvexServer.use((convex) => convex.action(api.boatAccounts.accessToken, {})));
