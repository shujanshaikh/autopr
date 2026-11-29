import { Duration, Effect, Option } from "effect";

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

const refreshClaimed = Effect.fnUntraced(function* (authorId: string, refreshToken: string, preferServer: boolean) {
  const tokens = yield* BoatOAuth.use((oauth) => oauth.refresh(refreshToken)).pipe(
    Effect.retry({ times: 1, while: (error) => !error.revoked }),
    Effect.tapError((error) => error.revoked
      ? runMutation(internal.boatAccounts.forgetRevokedInternal, { authorId, refreshToken }).pipe(Effect.ignore)
      : Effect.void),
    Effect.mapError((error) => error.revoked
      ? disconnected
      : error),
  );
  yield* runMutation(internal.boatAccounts.saveRefreshedInternal, { authorId, refreshToken, tokens });
  return { accessToken: tokens.accessToken, expiresAt: tokens.expiresAt, preferServer } satisfies BoatAccessToken;
});

export const freshBoatToken = Effect.fnUntraced(function* (
  authorId: string,
): Effect.fn.Return<Option.Option<BoatAccessToken>, BoatOAuthError | ConvexFailure, ActionContext | BoatOAuth> {
  const leaseId = crypto.randomUUID();
  for (let poll = 0; poll < MAX_REFRESH_POLLS; poll += 1) {
    const claim = yield* runMutation(internal.boatAccounts.claimRefreshInternal, { authorId, leaseId });
    if (claim.status === "never") return Option.none();
    if (claim.status === "disconnected") return yield* disconnected;
    if (claim.status === "fresh") {
      return Option.some({ accessToken: claim.accessToken, expiresAt: claim.expiresAt, preferServer: claim.preferServer });
    }
    if (claim.status === "claimed") return Option.some(yield* refreshClaimed(authorId, claim.refreshToken, claim.preferServer));
    yield* Effect.sleep(REFRESH_POLL);
  }
  return yield* new BoatOAuthError({ message: "Timed out waiting for the Boat token to refresh.", revoked: false });
});
