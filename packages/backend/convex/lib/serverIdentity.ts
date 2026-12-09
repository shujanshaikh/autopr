import { Effect } from "effect";

import { ClientError } from "./errors";
import { currentIdentity } from "./functions";

export const AUTOPR_SERVER_ISSUER = "https://autopr.invalid";
export const AUTOPR_SERVER_AUDIENCE = "autopr-server";
export const AUTOPR_SERVER_SUBJECT = "autopr:server";

export const requireServer = Effect.gen(function* () {
  const identity = yield* currentIdentity;
  if (identity?.issuer !== AUTOPR_SERVER_ISSUER || identity.subject !== AUTOPR_SERVER_SUBJECT) {
    return yield* new ClientError({ code: "UNAUTHORIZED" });
  }
});
