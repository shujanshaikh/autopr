import "@tanstack/react-start/server-only";

import { AUTOPR_SERVER_SUBJECT } from "@autopr/backend/convex/lib/serverIdentity";
import { getAuth } from "@workos/authkit-tanstack-react-start";
import { Cache, Clock, Context, Duration, Effect, Exit, Layer, Option, Redacted, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import { createRemoteJWKSet, jwtVerify } from "jose";

import { signServerToken } from "#/lib/server-token";
import { WorkOSClient, WorkOSError } from "#/lib/workos-client";
import {
  getWorkOSAccessTokenVerificationOptions,
  resolveWorkOSRequestAccessToken,
  WORKOS_ACCESS_TOKEN_HEADER,
} from "#/lib/workos-access-token";

export class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", {}) {
  override get message() {
    return "Unauthorized";
  }
}

type AuthKitUser = NonNullable<Awaited<ReturnType<typeof getAuth>>["user"]>;

export interface WorkOSAuth {
  readonly user: AuthKitUser;
  readonly accessToken: Redacted.Redacted<string>;
  readonly sessionId: string;
  readonly organizationId?: string | undefined;
}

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

const requestBearerToken = Effect.gen(function* () {
  const { headers } = yield* HttpServerRequest.HttpServerRequest;
  return Option.fromUndefinedOr(resolveWorkOSRequestAccessToken({
    dedicatedHeader: headers[WORKOS_ACCESS_TOKEN_HEADER],
    authorization: headers.authorization,
  }));
});

const authKitSession = Effect.tryPromise({ try: () => getAuth(), catch: (cause) => WorkOSError.fromCause(cause) });

export class WorkOSSession extends Context.Service<WorkOSSession, {
  readonly requireAuth: Effect.Effect<WorkOSAuth, Unauthorized | WorkOSError, HttpServerRequest.HttpServerRequest>;
  readonly requireBrowserAuth: Effect.Effect<WorkOSAuth, Unauthorized | WorkOSError>;
  readonly accessToken: Effect.Effect<Redacted.Redacted<string>, Unauthorized | WorkOSError, HttpServerRequest.HttpServerRequest>;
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

    const requireBrowserAuth = Effect.gen(function* () {
      const session = yield* authKitSession;
      if (!session.user) return yield* new Unauthorized();
      return {
        user: session.user,
        accessToken: Redacted.make(session.accessToken ?? ""),
        sessionId: session.sessionId ?? "",
        organizationId: session.organizationId ?? undefined,
      } satisfies WorkOSAuth;
    });

    const requireAuth = Effect.gen(function* () {
      const bearer = yield* requestBearerToken;
      return Option.isSome(bearer) ? (yield* Cache.get(bearerAuth, bearer.value)).auth : yield* requireBrowserAuth;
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
      requireBrowserAuth,
      accessToken,
      invalidateBearer: (token) => Cache.invalidate(bearerAuth, Redacted.value(token)),
    });
  }));

  static readonly layerOwner = (userId: string, organizationId?: string) => Layer.effect(WorkOSSession, Effect.gen(function* () {
    const workos = yield* WorkOSClient;
    const user = yield* Effect.cached(workos.use((client) => client.userManagement.getUser(userId)));
    const accessToken = signServerToken(userId, organizationId);
    return WorkOSSession.of({
      requireAuth: Effect.gen(function* () {
        return { user: yield* user, accessToken: yield* accessToken, sessionId: "", organizationId } satisfies WorkOSAuth;
      }),
      requireBrowserAuth: Effect.fail(new Unauthorized()),
      accessToken,
      invalidateBearer: () => Effect.void,
    });
  }));

  static readonly layerServer = Layer.succeed(WorkOSSession, WorkOSSession.of({
    requireAuth: Effect.fail(new Unauthorized()),
    requireBrowserAuth: Effect.fail(new Unauthorized()),
    accessToken: signServerToken(AUTOPR_SERVER_SUBJECT),
    invalidateBearer: () => Effect.void,
  }));

  static readonly layerTest = (auth: Option.Option<WorkOSAuth>) =>
    Layer.succeed(WorkOSSession, WorkOSSession.of({
      requireAuth: Option.match(auth, { onNone: () => Effect.fail(new Unauthorized()), onSome: Effect.succeed }),
      requireBrowserAuth: Option.match(auth, { onNone: () => Effect.fail(new Unauthorized()), onSome: Effect.succeed }),
      accessToken: Option.match(auth, {
        onNone: () => Effect.fail(new Unauthorized()),
        onSome: (signedIn) => Effect.succeed(signedIn.accessToken),
      }),
      invalidateBearer: () => Effect.void,
    }));
}
