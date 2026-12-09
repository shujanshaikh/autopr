"use node";

import { SandboxError, SandboxProviderFailure, SandboxRefused, withBoatCredentials } from "@autopr/agent/sandbox";
import { Effect } from "effect";

import type { ActionContext } from "./action";
import { freshBoatToken } from "./boatAccount";
import type { BoatOAuth, BoatOAuthError } from "./boatOAuth";
import type { ConvexFailure } from "./errors";

const boatSandboxError = (error: BoatOAuthError | ConvexFailure) => new SandboxError({
  reason: error._tag === "BoatOAuthError" && error.revoked
    ? new SandboxRefused({ message: error.message })
    : new SandboxProviderFailure({ message: error.message, cause: error }),
});

export const asBoatOwner = (authorId: string | undefined) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    if (authorId === undefined) return yield* effect;
    const context = yield* Effect.context<ActionContext | BoatOAuth>();
    const source = freshBoatToken(authorId).pipe(Effect.provideContext(context), Effect.mapError(boatSandboxError));
    return yield* effect.pipe(withBoatCredentials(source));
  });
