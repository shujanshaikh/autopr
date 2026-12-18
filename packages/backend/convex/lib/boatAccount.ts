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
}

const disconnected = new BoatOAuthError({ message: "Boat is disconnected. Connect Boat again in Settings.", revoked: true });
const renewedElsewhere = new BoatOAuthError({ message: "Boat refused a token another request may have just renewed. Try again.", revoked: false });

const refreshClaimed = Effect.fn("BoatAccount.refresh")(function* (authorId: string, refreshToken: string, leaseId: string) {
  const tokens = yield* BoatOAuth.use((oauth) => oauth.refresh(refreshToken)).pipe(
    Effect.retry({ times: 1, while: (error) => !error.revoked }),
    Effect.catch((error) => error.revoked
      ? runMutation(internal.boatAccounts.forgetRevokedInternal, { authorId, refreshToken, leaseId }).pipe(
          Effect.orElseSucceed(() => false),
          Effect.tap((forgotten) => Effect.logWarning(forgotten
            ? "Boat revoked the user's connection"
            : "Boat refused a refresh token another request may have renewed; keeping the connection")),
          Effect.andThen((forgotten) => Effect.fail(forgotten ? disconnected : renewedElsewhere)),
        )
      : Effect.logWarning("Could not refresh the user's Boat token", error).pipe(Effect.andThen(Effect.fail(error)))),
  );
  yield* runMutation(internal.boatAccounts.saveRefreshedInternal, { authorId, refreshToken, tokens });
  return { accessToken: tokens.accessToken, expiresAt: tokens.expiresAt } satisfies BoatAccessToken;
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
      return Option.some({ accessToken: claim.accessToken, expiresAt: claim.expiresAt });
    case "claimed":
      return Option.some(yield* refreshClaimed(authorId, claim.refreshToken, leaseId));
    case "busy":
      return yield* new BoatOAuthError({ message: "Timed out waiting for the Boat token to refresh.", revoked: false });
  }
}, (effect, authorId) => Effect.annotateLogs(effect, { authorId }));
