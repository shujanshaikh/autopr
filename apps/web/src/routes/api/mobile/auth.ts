import { createFileRoute } from "@tanstack/react-router";
import type { WorkOS } from "@workos-inc/node";
import { Effect, Option, Schema } from "effect";
import { HttpServerRequest } from "effect/http";

import { NO_STORE_HEADERS, runRoute } from "#/lib/api-route-server";
import { optionalEnv, WorkOSClient } from "#/lib/workos-client";
import { WorkOSSession } from "#/lib/workos-session";

const MobileAuthRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("start"),
    redirectUri: Schema.String,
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

/** The app's own scheme; development also accepts loopback redirects. */
const isAllowedRedirectUri = Effect.fnUntraced(function* (value: string) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  const development = Option.contains(yield* optionalEnv("NODE_ENV"), "development");
  return url.protocol === "autopr:" || (development && (url.hostname === "localhost" || url.hostname === "127.0.0.1"));
});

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

const invalidRequest = () => Response.json({ error: "Invalid mobile authentication request." }, { status: 400 });
const noStore = (body: unknown) => Response.json(body, { headers: NO_STORE_HEADERS });

/** The mobile app's WorkOS sign-in: PKCE start and code exchange, refresh, and sign-out. */
const mobileAuth = Effect.gen(function* () {
  const body = yield* Effect.option(HttpServerRequest.schemaBodyJson(MobileAuthRequest));
  if (Option.isNone(body)) return invalidRequest();
  const input = body.value;
  if (input.action === "start" && !(yield* isAllowedRedirectUri(input.redirectUri))) return invalidRequest();

  const workos = yield* WorkOSClient;
  const configured = yield* Effect.result(Effect.all([workos.apiKey, workos.clientId]));
  if (configured._tag === "Failure") return Response.json({ error: configured.failure.message }, { status: 500 });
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
    Effect.catch((error) => Effect.succeed(Response.json({ error: error.message || "Authentication failed." }, { status: 401 }))),
  );
});

export const Route = createFileRoute("/api/mobile/auth")({
  server: {
    handlers: { POST: ({ request }) => runRoute(request, mobileAuth) },
  },
});
