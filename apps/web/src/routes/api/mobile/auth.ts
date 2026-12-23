import { MOBILE_AUTH_REDIRECT_URI } from "@autopr/shared/web-api";
import { createFileRoute } from "@tanstack/react-router";
import type { WorkOS } from "@workos-inc/node";
import { Effect, Option, Schema } from "effect";
import { HttpServerRequest } from "effect/http";

import { NO_STORE_HEADERS, runRoute } from "#/lib/api-route-server";
import { WorkOSClient } from "#/lib/workos-client";
import { WorkOSSession } from "#/lib/workos-session";

const MobileAuthRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("start"),
    redirectUri: Schema.Literal(MOBILE_AUTH_REDIRECT_URI),
    screenHint: Schema.optional(Schema.Literals(["sign-in", "sign-up"])),
    provider: Schema.optional(Schema.Literals(["authkit", "google"])),
  }),
  Schema.Struct({
    action: Schema.Literal("exchange"),
    code: Schema.NonEmptyString,
    codeVerifier: Schema.String.check(Schema.isMinLength(32)),
  }),
  Schema.Struct({ action: Schema.Literal("refresh"), refreshToken: Schema.NonEmptyString }),
  Schema.Struct({ action: Schema.Literal("logout") }),
]);

function sessionResponse(session: Awaited<ReturnType<WorkOS["userManagement"]["authenticateWithCode"]>>) {
  return {
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    organizationId: session.organizationId,
    user: {
      id: session.user.id,
      email: session.user.email,
      firstName: session.user.firstName,
      lastName: session.user.lastName,
      profilePictureUrl: session.user.profilePictureUrl,
    },
  };
}

const noStore = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE_HEADERS });

const mobileAuth = Effect.gen(function* () {
  const body = yield* Effect.option(HttpServerRequest.schemaBodyJson(MobileAuthRequest));
  if (Option.isNone(body)) return noStore({ error: "Invalid mobile authentication request." }, 400);
  const input = body.value;

  const workos = yield* WorkOSClient;
  const configured = yield* Effect.result(Effect.all([workos.apiKey, workos.clientId]));
  if (configured._tag === "Failure") return noStore({ error: "Authentication is unavailable." }, 500);
  const [, clientId] = configured.success;

  const respond = Effect.gen(function* () {
    switch (input.action) {
      case "start":
        return noStore(yield* workos.use((sdk) => sdk.userManagement.getAuthorizationUrlWithPKCE({
          clientId,
          provider: input.provider === "google" ? "GoogleOAuth" : "authkit",
          redirectUri: input.redirectUri,
          ...(input.provider === "google" ? {} : { screenHint: input.screenHint }),
        })));
      case "exchange":
        return noStore(sessionResponse(yield* workos.use((sdk) => sdk.userManagement.authenticateWithCode({
          clientId,
          code: input.code,
          codeVerifier: input.codeVerifier,
        }))));
      case "logout": {
        const session = yield* WorkOSSession;
        const auth = yield* session.requireAuth;
        if (auth.sessionId) yield* workos.use((sdk) => sdk.userManagement.revokeSession({ sessionId: auth.sessionId }));
        yield* session.invalidateBearer(auth.accessToken);
        return noStore({ success: true });
      }
      case "refresh":
        return noStore(sessionResponse(yield* workos.use((sdk) => sdk.userManagement.authenticateWithRefreshToken({
          clientId,
          refreshToken: input.refreshToken,
        }))));
    }
  });
  return yield* respond.pipe(
    Effect.catch((error) => Effect.succeed(error._tag !== "WorkOSError" || error.isRefusal
      ? noStore({ error: "Authentication failed." }, 401)
      : noStore({ error: "Sign-in is not answering. Try again in a moment." }, 503))),
  );
});

export const Route = createFileRoute("/api/mobile/auth")({
  server: {
    handlers: { POST: ({ request }) => runRoute(request, mobileAuth) },
  },
});
