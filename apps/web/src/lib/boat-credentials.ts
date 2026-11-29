import { SandboxError, SandboxProviderFailure, withBoatCredentials, type BoatAccessToken } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { Effect, Option } from "effect";

import { ConvexServer } from "#/lib/convex-server";

export const boatTokenSource = <E>(request: Effect.Effect<BoatAccessToken | null, E>) => request.pipe(
  Effect.map(Option.fromNullishOr),
  Effect.mapError((error) => new SandboxError({
    reason: new SandboxProviderFailure({ message: error instanceof Error ? error.message : String(error), cause: error }),
  })),
);

export const actingWithBoat = <R>(request: Effect.Effect<BoatAccessToken | null, unknown, R>) =>
  <A, E, RE>(effect: Effect.Effect<A, E, RE>) => Effect.gen(function* () {
    const context = yield* Effect.context<R>();
    return yield* effect.pipe(withBoatCredentials(boatTokenSource(request.pipe(Effect.provideContext(context)))));
  });

export const withSessionBoat = actingWithBoat(ConvexServer.use((convex) => convex.action(api.boatAccounts.accessToken, {})));
