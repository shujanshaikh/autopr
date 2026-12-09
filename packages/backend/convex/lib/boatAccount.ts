import { Duration, Effect, Option, Schedule } from "effect";

import { internal } from "../_generated/api";
import { type ActionContext, runMutation } from "./action";
import { BoatOAuth, BoatOAuthError } from "./boatOAuth";
import type { ConvexFailure } from "./errors";

export const BOAT_REFRESH_MARGIN_MS = 10 * 60_000;
export const BOAT_REFRESH_LEASE_MS = 45_000;
const REFRESH_POLL = Duration.millis(500);
const MAX_REFRESH_POLLS = 120;

export interface BoatAccessToken {
  readonly accessToken: string;
  readonly expiresAt: number;
  readonly preferServer: boolean;
}

const disconnected = new BoatOAuthError({ message: "Boat is disconnected. Connect Boat again in Settings.", revoked: true });

const refreshClaimed = Effect.fn("BoatAccount.refresh")(function* (authorId: string, refreshToken: string, preferServer: boolean) {
  const tokens = yield* BoatOAuth.use((oauth) => oauth.refresh(refreshToken)).pipe(
    Effect.retry({ times: 1, while: (error) => !error.revoked }),
    Effect.tapError((error) => error.revoked
      ? Effect.logWarning("Boat revoked the user's connection").pipe(
          Effect.andThen(runMutation(internal.boatAccounts.forgetRevokedInternal, { authorId, refreshToken })),
          Effect.ignore,
        )
      : Effect.logWarning("Could not refresh the user's Boat token", error)),
    Effect.mapError((error) => error.revoked ? disconnected : error),
  );
  yield* runMutation(internal.boatAccounts.saveRefreshedInternal, { authorId, refreshToken, tokens });
  return { accessToken: tokens.accessToken, expiresAt: tokens.expiresAt, preferServer } satisfies BoatAccessToken;
});

export const freshBoatToken = Effect.fn("BoatAccount.freshToken")(function* (
  authorId: string,
): Effect.fn.Return<Option.Option<BoatAccessToken>, BoatOAuthError | ConvexFailure, ActionContext | BoatOAuth> {
  const leaseId = crypto.randomUUID();
  const claim = yield* runMutation(internal.boatAccounts.claimRefreshInternal, { authorId, leaseId }).pipe(
    Effect.repeat({ until: (claim) => claim.status !== "busy", schedule: Schedule.spaced(REFRESH_POLL), times: MAX_REFRESH_POLLS }),
  );
  yield* Effect.annotateCurrentSpan("boat.token", claim.status);
  switch (claim.status) {
    case "never":
      return Option.none();
    case "disconnected":
      return yield* disconnected;
    case "fresh":
      return Option.some({ accessToken: claim.accessToken, expiresAt: claim.expiresAt, preferServer: claim.preferServer });
    case "claimed":
      return Option.some(yield* refreshClaimed(authorId, claim.refreshToken, claim.preferServer));
    case "busy":
      return yield* new BoatOAuthError({ message: "Timed out waiting for the Boat token to refresh.", revoked: false });
  }
}, (effect, authorId) => Effect.annotateLogs(effect, { authorId }));
