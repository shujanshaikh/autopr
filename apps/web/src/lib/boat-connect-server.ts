import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import { Effect, Option, Result, Schema } from "effect";
import { Base64Url } from "effect/encoding";
import { nanoid } from "nanoid";

import { ApiError, NO_STORE_HEADERS } from "#/lib/api-route-server";
import { ConvexServer } from "#/lib/convex-server";
import { WorkOSSession } from "#/lib/workos-session";

const COOKIE = "autopr-boat-oauth";
const COOKIE_MAX_AGE_SECONDS = 10 * 60;
const SETTINGS_PATH = "/dashboard?settings=sandboxes";

const PendingConnect = Schema.fromJsonString(Schema.Struct({
  userId: Schema.String,
  state: Schema.String,
  verifier: Schema.String,
}));
const decodePending = Schema.decodeUnknownOption(PendingConnect);
const encodePending = Schema.encodeSync(PendingConnect);

const callbackUrl = (url: URL) => `${url.origin}/api/boat/callback`;

function cookie(url: URL, value: string, maxAge: number) {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${COOKIE}=${value}; Path=/api/boat; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function readPending(request: Request) {
  const raw = request.headers.get("cookie")?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);
  if (!raw) return Option.none();
  return Option.flatMap(Result.getSuccess(Base64Url.decodeString(raw)), decodePending);
}

const redirect = (location: string, setCookie: string) =>
  new Response(null, { status: 302, headers: { ...NO_STORE_HEADERS, Location: location, "Set-Cookie": setCookie } });

const signedInUserId = WorkOSSession.use((session) => session.requireAuth).pipe(Effect.map((auth) => auth.user.id));

const sha256 = (text: string) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).pipe(
    Effect.map((digest) => Base64Url.encode(new Uint8Array(digest))),
  );

export const startBoatConnect = Effect.fn("startBoatConnect")(function* (request: Request) {
  const url = new URL(request.url);
  const pending = {
    userId: yield* signedInUserId,
    state: nanoid(32),
    verifier: Base64Url.encode(crypto.getRandomValues(new Uint8Array(48))),
  };
  const codeChallenge = yield* sha256(pending.verifier);
  const authorizationUrl = yield* ConvexServer.use((convex) => convex.action(api.boatAccounts.authorizationUrl, {
    redirectUri: callbackUrl(url),
    state: pending.state,
    codeChallenge,
  }));
  return redirect(authorizationUrl, cookie(url, Base64Url.encode(encodePending(pending)), COOKIE_MAX_AGE_SECONDS));
});

export const finishBoatConnect = Effect.fn("finishBoatConnect")(function* (request: Request) {
  const url = new URL(request.url);
  const pending = readPending(request);
  const userId = yield* signedInUserId;
  if (Option.isNone(pending) || url.searchParams.get("state") !== pending.value.state || pending.value.userId !== userId) {
    return yield* new ApiError({
      status: 400,
      code: "BOAT_CONNECT_EXPIRED",
      message: "This Boat sign-in expired. Start connecting Boat again from Settings.",
    });
  }
  const done = redirect(`${url.origin}${SETTINGS_PATH}`, cookie(url, "", 0));
  const declined = url.searchParams.get("error");
  if (declined !== null) {
    yield* Effect.logInfo("Boat sign-in ended without a connection").pipe(Effect.annotateLogs({ error: declined }));
    return done;
  }
  const code = url.searchParams.get("code");
  if (!code) {
    return yield* new ApiError({ status: 400, code: "BOAT_CONNECT_FAILED", message: "Boat did not return an authorization code." });
  }
  yield* ConvexServer.use((convex) => convex.action(api.boatAccounts.connect, {
    code,
    codeVerifier: pending.value.verifier,
    redirectUri: callbackUrl(url),
  }));
  return done;
});
