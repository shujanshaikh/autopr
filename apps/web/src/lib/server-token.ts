import { AUTOPR_SERVER_AUDIENCE, AUTOPR_SERVER_ISSUER } from "@autopr/backend/convex/lib/serverIdentity";
import { Effect, Option, Redacted } from "effect";
import { importPKCS8, SignJWT } from "jose";

import { optionalEnv, WorkOSError } from "#/lib/workos-client";

const SERVER_TOKEN_TTL_SECONDS = 5 * 60;

const signingKey = Effect.gen(function* () {
  const pem = yield* optionalEnv("AUTOPR_SERVER_JWT_PRIVATE_KEY").pipe(Effect.orElseSucceed(Option.none<string>));
  if (Option.isNone(pem)) {
    return yield* new WorkOSError({ message: "Set AUTOPR_SERVER_JWT_PRIVATE_KEY to run threads without a browser session." });
  }
  return yield* Effect.tryPromise({
    try: () => importPKCS8(pem.value.replaceAll("\\n", "\n"), "ES256"),
    catch: (cause) => new WorkOSError({ message: "AUTOPR_SERVER_JWT_PRIVATE_KEY is not a PKCS#8 ES256 key.", cause }),
  });
});

export const signServerToken = Effect.fn("signServerToken")(function* (subject: string, organizationId?: string) {
  const key = yield* signingKey;
  const token = yield* Effect.tryPromise({
    try: () => new SignJWT(organizationId ? { org_id: organizationId } : {})
      .setProtectedHeader({ alg: "ES256", kid: AUTOPR_SERVER_AUDIENCE })
      .setIssuer(AUTOPR_SERVER_ISSUER)
      .setAudience(AUTOPR_SERVER_AUDIENCE)
      .setSubject(subject)
      .setIssuedAt()
      .setExpirationTime(`${SERVER_TOKEN_TTL_SECONDS}s`)
      .sign(key),
    catch: (cause) => WorkOSError.fromCause(cause),
  });
  return Redacted.make(token);
});
