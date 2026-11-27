import "@tanstack/react-start/server-only";

import { getAuth } from "@workos/authkit-tanstack-react-start";
import { Cache, Clock, Context, Duration, Effect, Exit, Layer, Option, Redacted, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import { createRemoteJWKSet, jwtVerify } from "jose";

import { WorkOSClient, WorkOSError } from "#/lib/workos-client";
import {
  getWorkOSAccessTokenVerificationOptions,
  resolveWorkOSRequestAccessToken,
  WORKOS_ACCESS_TOKEN_HEADER,
} from "#/lib/workos-access-token";

/** The request has no valid WorkOS session or bearer token; API routes answer 401. */
export class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", {}) {
  override get message() {
    return "Unauthorized";
  }
}

type AuthKitUser = NonNullable<Awaited<ReturnType<typeof getAuth>>["user"]>;

/** The signed-in WorkOS user of a request. */
export interface WorkOSAuth {
  readonly user: AuthKitUser;
  readonly accessToken: Redacted.Redacted<string>;
  /** Empty when the session carries no ID. */
  readonly sessionId: string;
  readonly organizationId?: string | undefined;
}

/** A bearer token stays verified this long at most, so a revoked session stops working soon after. */
const BEARER_AUTH_TTL = Duration.minutes(1);

const lenient = <S extends Schema.Constraint>(schema: S) =>
  Schema.optionalKey(schema).pipe(Schema.catchDecoding(() => Effect.succeedNone));

const AccessTokenClaims = Schema.Struct({
  sub: Schema.String,
  client_id: Schema.optionalKey(Schema.String),
  sid: lenient(Schema.String),
  org_id: lenient(Schema.String),
  exp: lenient(Schema.Number),
});

/** The request's WorkOS bearer token, unverified; the dedicated header wins over `Authorization`. */
const requestBearerToken = Effect.gen(function* () {
  const { headers } = yield* HttpServerRequest.HttpServerRequest;
  return Option.fromUndefinedOr(resolveWorkOSRequestAccessToken({
    dedicatedHeader: headers[WORKOS_ACCESS_TOKEN_HEADER],
    authorization: headers.authorization,
  }));
});

const authKitSession = Effect.tryPromise({ try: () => getAuth(), catch: (cause) => WorkOSError.fromCause(cause) });

/**
 * Who a request is signed in as: a WorkOS bearer token (mobile and API
 * clients) or the AuthKit cookie session. Verified bearer tokens are cached
 * for a minute, or until their expiry when sooner.
 */
export class WorkOSSession extends Context.Service<WorkOSSession, {
  readonly requireAuth: Effect.Effect<WorkOSAuth, Unauthorized | WorkOSError, HttpServerRequest.HttpServerRequest>;
  /** The request's access token for Convex, which verifies it. */
  readonly accessToken: Effect.Effect<Redacted.Redacted<string>, Unauthorized | WorkOSError, HttpServerRequest.HttpServerRequest>;
  /** Forgets a verified bearer token, for example after its session was revoked. */
  invalidateBearer(accessToken: Redacted.Redacted<string>): Effect.Effect<void>;
}>()("@autopr/web/lib/workos-session/WorkOSSession") {
  static readonly layer = Layer.effect(WorkOSSession, Effect.gen(function* () {
    const workos = yield* WorkOSClient;
    const jwks = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
    const keySet = (clientId: string) => {
      const existing = jwks.get(clientId);
      if (existing) return existing;
      const created = createRemoteJWKSet(new URL(`https://api.workos.com/sso/jwks/${encodeURIComponent(clientId)}`));
      jwks.set(clientId, created);
      return created;
    };

    const verifyBearer = Effect.fnUntraced(function* (token: string) {
      const clientId = yield* workos.clientId;
      yield* workos.apiKey;
      const verified = yield* Effect.gen(function* () {
        const { payload } = yield* Effect.tryPromise(() =>
          jwtVerify(token, keySet(clientId), getWorkOSAccessTokenVerificationOptions(clientId)));
        const claims = yield* Schema.decodeUnknownEffect(AccessTokenClaims)(payload);
        if (claims.client_id !== undefined && claims.client_id !== clientId) return yield* new Unauthorized();
        const user = yield* workos.use((client) => client.userManagement.getUser(claims.sub));
        return { claims, user };
      }).pipe(Effect.mapError(() => new Unauthorized()));
      const { claims, user } = verified;
      const now = yield* Clock.currentTimeMillis;
      const ttl = Duration.min(
        BEARER_AUTH_TTL,
        Duration.millis(claims.exp === undefined ? Infinity : Math.max(0, claims.exp * 1000 - now)),
      );
      const auth: WorkOSAuth = {
        user,
        accessToken: Redacted.make(token),
        sessionId: claims.sid ?? "",
        organizationId: claims.org_id,
      };
      return { auth, ttl };
    });

    const bearerAuth = yield* Cache.makeWith(verifyBearer, {
      capacity: 100,
      timeToLive: Exit.match({ onFailure: () => Duration.zero, onSuccess: ({ ttl }) => ttl }),
    });

    const requireAuth = Effect.gen(function* () {
      const bearer = yield* requestBearerToken;
      if (Option.isSome(bearer)) return (yield* Cache.get(bearerAuth, bearer.value)).auth;
      const session = yield* authKitSession;
      if (!session.user) return yield* new Unauthorized();
      return {
        user: session.user,
        accessToken: Redacted.make(session.accessToken ?? ""),
        sessionId: session.sessionId ?? "",
        organizationId: session.organizationId ?? undefined,
      } satisfies WorkOSAuth;
    }).pipe(Effect.withSpan("WorkOSSession.requireAuth"));

    const accessToken = Effect.gen(function* () {
      const bearer = yield* requestBearerToken;
      if (Option.isSome(bearer)) return Redacted.make(bearer.value);
      const session = yield* authKitSession;
      if (!session.user || !session.accessToken) return yield* new Unauthorized();
      return Redacted.make(session.accessToken);
    });

    return WorkOSSession.of({
      requireAuth,
      accessToken,
      invalidateBearer: (token) => Cache.invalidate(bearerAuth, Redacted.value(token)),
    });
  }));

  /** Every request is signed in as `auth`, or signed out when it is none. */
  static readonly layerTest = (auth: Option.Option<WorkOSAuth>) =>
    Layer.succeed(WorkOSSession, WorkOSSession.of({
      requireAuth: Option.match(auth, { onNone: () => Effect.fail(new Unauthorized()), onSome: Effect.succeed }),
      accessToken: Option.match(auth, {
        onNone: () => Effect.fail(new Unauthorized()),
        onSome: (signedIn) => Effect.succeed(signedIn.accessToken),
      }),
      invalidateBearer: () => Effect.void,
    }));
}
