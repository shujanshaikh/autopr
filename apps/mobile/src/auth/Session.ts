import { Clock, Context, Deferred, Duration, Effect, Layer, Option, Redacted, Ref, Schema, Semaphore, Stream, SubscriptionRef } from "effect";
import { HttpClientRequest } from "effect/http";

import { decodeJson, jsonRequest, makeWebClient, withTimeout, type JsonRequestOptions } from "../api/http";
import { AuthBrowser } from "./AuthBrowser";
import { SecureStorage } from "./SecureStorage";

export const SESSION_KEY = "autopr.mobile.session.v1";
const VERIFIER_KEY = "autopr.mobile.pkce-verifier.v1";
const REDIRECT_URI = "autopr://auth/callback";
const AUTH_PATH = "/api/mobile/auth";
/** How long before expiry an access token is refreshed ahead of use. */
const REFRESH_BUFFER = Duration.seconds(90);
const REVOKE_TIMEOUT = Duration.seconds(5);

const JwtExpiry = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(Schema.fromJsonString(Schema.Struct({ exp: Schema.Finite }))),
);

/** A WorkOS session from `/api/mobile/auth`. The JSON-encoded form is what the keychain keeps. */
export class MobileSession extends Schema.Class<MobileSession>("@autopr/mobile/auth/MobileSession")({
  accessToken: Schema.RedactedFromValue(Schema.NonEmptyString),
  refreshToken: Schema.RedactedFromValue(Schema.NonEmptyString),
  organizationId: Schema.optionalKey(Schema.String),
  user: Schema.Struct({
    id: Schema.NonEmptyString,
    email: Schema.String,
    firstName: Schema.NullOr(Schema.String),
    lastName: Schema.NullOr(Schema.String),
    profilePictureUrl: Schema.NullOr(Schema.String),
  }),
}) {
  /** When the access token expires, in epoch milliseconds; none for a token without a JWT `exp`. */
  get accessTokenExpiresAt(): Option.Option<number> {
    const payload = Redacted.value(this.accessToken).split(".")[1];
    if (!payload) return Option.none();
    return Schema.decodeUnknownOption(JwtExpiry)(payload).pipe(Option.map(({ exp }) => exp * 1000));
  }
}

const StoredSession = Schema.fromJsonString(MobileSession);
const decodeStoredJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSession = Schema.decodeUnknownOption(MobileSession);
const encodeStoredSession = Schema.encodeEffect(StoredSession);

const AuthorizationFlow = Schema.Struct({
  url: Schema.String,
  state: Schema.String,
  codeVerifier: Schema.String,
});

const AuthCallback = Schema.Struct({ code: Schema.NonEmptyString, state: Schema.String });

/** The browser came back without a code, the verifier, or the state the flow started with. */
export class SignInVerificationError extends Schema.TaggedError<SignInVerificationError>()(
  "SignInVerificationError",
  {},
) {
  override get message() {
    return "The sign-in response could not be verified.";
  }
}

/** What the app shows about who is signed in. */
export interface AuthState {
  /** True until the session saved on this device has been read. */
  readonly loading: boolean;
  readonly session: MobileSession | null;
  /** Why the last sign-in, refresh, restore, or revoke failed. */
  readonly error: string | null;
}

/**
 * `generation` counts sign-ins and sign-outs. A refresh or write that started
 * in an older generation must not touch the state of a newer one.
 */
interface State extends AuthState {
  readonly generation: number;
}

/**
 * The signed-in WorkOS session: restores it from the keychain, signs in through
 * the web app in the system browser, refreshes it before it expires, and signs out.
 * Every transition is atomic on one state, and keychain writes are serialized
 * and dropped once a newer sign-in or sign-out happened.
 */
export class Session extends Context.Service<Session, {
  /** The auth state, starting with the current one. */
  readonly changes: Stream.Stream<AuthState>;
  /**
   * The access token, once the saved session has been read, refreshed first
   * when it expires within 90 seconds or `forceRefresh`. None when signed out
   * or when the refresh failed.
   */
  accessToken(forceRefresh?: boolean): Effect.Effect<Option.Option<Redacted.Redacted<string>>>;
  /** PKCE sign-in in the system browser. A failure lands in `error`. */
  readonly signIn: Effect.Effect<void>;
  /** Forgets the session on this device at once, then revokes it on the server. */
  readonly signOut: Effect.Effect<void>;
}>()("@autopr/mobile/auth/Session") {
  /** Requires `SecureStorage`, `AuthBrowser`, and an `HttpClient`. Restores the saved session in the background. */
  static readonly layer = Layer.effect(Session, Effect.gen(function* () {
    const storage = yield* SecureStorage;
    const browser = yield* AuthBrowser;
    const send = yield* makeWebClient;
    const scope = yield* Effect.scope;
    const state = yield* SubscriptionRef.make<State>({ generation: 0, loading: true, session: null, error: null });
    const writes = yield* Semaphore.make(1);
    const isRestored = yield* Deferred.make<void>();
    const refreshing = yield* Ref.make(Option.none<Deferred.Deferred<Option.Option<Redacted.Redacted<string>>>>());

    const authRequest = <S extends Schema.Decoder<unknown>>(
      schema: S,
      body: object,
      options: JsonRequestOptions & { readonly accessToken?: Redacted.Redacted<string> } = {},
    ) => {
      const request = jsonRequest("POST", AUTH_PATH, body);
      return send(options.accessToken ? HttpClientRequest.bearerToken(request, options.accessToken) : request).pipe(
        Effect.flatMap(decodeJson(schema)),
        withTimeout(options.timeout),
      );
    };

    const generation = Effect.map(SubscriptionRef.get(state), (current) => current.generation);

    /** Applies `next` if `generation` is still current; whether it did. */
    const applyIn = (at: number, next: (current: State) => State) =>
      SubscriptionRef.modify(state, (current) =>
        current.generation === at ? [true, next(current)] : [false, current]);

    /** Starts a new generation with `change` applied, cancelling any refresh in flight; returns it. */
    const startGeneration = (change: Partial<AuthState>) =>
      SubscriptionRef.modify(state, (current) => {
        const next = current.generation + 1;
        return [next, { ...current, ...change, generation: next }];
      }).pipe(Effect.tap(Ref.set(refreshing, Option.none())));

    /**
     * Saves `session` (or removes it) once earlier writes settle, unless a newer
     * generation started meanwhile. Uninterruptible: the native write cannot be
     * cancelled, so the next write must not start before it settles.
     */
    const persist = (session: MobileSession | null, at: number) =>
      writes.withPermits(1)(Effect.gen(function* () {
        if ((yield* generation) !== at) return;
        if (session === null) return yield* storage.remove(SESSION_KEY);
        yield* storage.set(SESSION_KEY, yield* Effect.orDie(encodeStoredSession(session)));
      })).pipe(Effect.uninterruptible);

    const restore = Effect.gen(function* () {
      const stored = yield* storage.get(SESSION_KEY);
      // Unreadable JSON is an error; JSON that is not a usable session restores nothing.
      const session = stored === null ? Option.none() : decodeSession(yield* decodeStoredJson(stored));
      yield* SubscriptionRef.update(state, (current) => ({
        ...current,
        loading: false,
        session: current.generation === 0 ? Option.getOrNull(session) : current.session,
      }));
    }).pipe(
      Effect.catch(() => SubscriptionRef.update(state, (current) => ({
        ...current,
        loading: false,
        // A sign-in or sign-out since launch owns the error now.
        error: current.generation === 0 ? "The saved session could not be restored." : current.error,
      }))),
      Effect.ensuring(Deferred.succeed(isRestored, undefined)),
    );

    const refreshSession = Effect.gen(function* () {
      const { session, generation: at } = yield* SubscriptionRef.get(state);
      if (session === null) return Option.none<Redacted.Redacted<string>>();
      return yield* authRequest(MobileSession, { action: "refresh", refreshToken: Redacted.value(session.refreshToken) }).pipe(
        Effect.matchEffect({
          onSuccess: Effect.fnUntraced(function* (next) {
            if (!(yield* applyIn(at, (current) => ({ ...current, session: next, error: null })))) return Option.none();
            // The refreshed session is live either way; a failed write only costs the next app start a refresh.
            yield* persist(next, at).pipe(Effect.catch((error) => Effect.logWarning("Could not save the refreshed session", error)));
            return (yield* generation) === at ? Option.some(next.accessToken) : Option.none();
          }),
          onFailure: Effect.fnUntraced(function* (error) {
            const rejected = error.reason._tag === "ErrorResponse" && [400, 401, 403].includes(error.reason.status);
            if (!rejected) {
              yield* applyIn(at, (current) => ({ ...current, error: "Could not reach the server. Check your connection." }));
              return Option.none();
            }
            if ((yield* generation) !== at) return Option.none();
            const expired = yield* startGeneration({ session: null, error: "Your session expired. Sign in again." });
            yield* persist(null, expired).pipe(Effect.catch((cause) => Effect.logWarning("Could not forget the expired session", cause)));
            return Option.none();
          }),
        }),
      );
    });

    /** One refresh at a time: callers join the one in flight. It runs in the service scope, so a caller's interruption does not cancel it for the others. */
    const refresh = Effect.gen(function* () {
      const fresh = yield* Deferred.make<Option.Option<Redacted.Redacted<string>>>();
      const joined = yield* Ref.modify(refreshing, (current) =>
        Option.isSome(current) ? [current.value, current] : [fresh, Option.some(fresh)]);
      if (joined === fresh) {
        yield* refreshSession.pipe(
          Deferred.into(fresh),
          Effect.ensuring(Ref.update(refreshing, (current) =>
            Option.isSome(current) && current.value === fresh ? Option.none() : current)),
          Effect.forkIn(scope),
        );
      }
      return yield* Deferred.await(joined);
    });

    const accessToken = Effect.fn("Session.accessToken")(function* (forceRefresh = false) {
      yield* Deferred.await(isRestored);
      const { session } = yield* SubscriptionRef.get(state);
      if (session === null) return Option.none<Redacted.Redacted<string>>();
      if (forceRefresh) return yield* refresh;
      const now = yield* Clock.currentTimeMillis;
      const expiresAt = session.accessTokenExpiresAt;
      if (Option.isSome(expiresAt) && expiresAt.value <= now + Duration.toMillis(REFRESH_BUFFER)) return yield* refresh;
      return Option.some(session.accessToken);
    });

    /** The browser redirect and the verifier, which the keychain holds only while the browser is open. */
    const browserRedirect = Effect.fnUntraced(function* (flow: typeof AuthorizationFlow.Type) {
      yield* Effect.acquireRelease(
        storage.set(VERIFIER_KEY, flow.codeVerifier),
        () => Effect.ignore(storage.remove(VERIFIER_KEY)),
      );
      const redirect = yield* browser.openAuthSession(flow.url, REDIRECT_URI);
      if (Option.isNone(redirect)) return Option.none();
      const verifier = yield* storage.get(VERIFIER_KEY);
      return Option.some({ url: redirect.value, verifier });
    }, Effect.scoped);

    /** Runs the browser flow and, while generation `at` is current, signs in with its session. */
    const signInAt = Effect.fnUntraced(function* (at: number) {
      const flow = yield* authRequest(AuthorizationFlow, {
        action: "start",
        redirectUri: REDIRECT_URI,
        screenHint: "sign-in",
        provider: "authkit",
      });
      const redirect = yield* browserRedirect(flow);
      if (Option.isNone(redirect)) return;

      const params = yield* Effect.try({
        try: () => Object.fromEntries(new URL(redirect.value.url).searchParams),
        catch: () => new SignInVerificationError(),
      }).pipe(Effect.map(Schema.decodeUnknownOption(AuthCallback)));
      const verifier = redirect.value.verifier;
      if (Option.isNone(params) || params.value.state !== flow.state || !verifier) {
        return yield* new SignInVerificationError();
      }

      const session = yield* authRequest(MobileSession, { action: "exchange", code: params.value.code, codeVerifier: verifier });
      if (yield* applyIn(at, (current) => ({ ...current, session, error: null }))) yield* persist(session, at);
    });

    const signIn = Effect.gen(function* () {
      // Claimed up front, so a sign-out or a newer sign-in meanwhile wins over this one.
      const at = yield* startGeneration({ error: null });
      yield* signInAt(at).pipe(Effect.catch((error) => applyIn(at, (current) => ({ ...current, error: error.message }))));
    }).pipe(Effect.withSpan("Session.signIn"));

    const signOut = Effect.gen(function* () {
      const accessToken = Option.fromNullishOr((yield* SubscriptionRef.get(state)).session?.accessToken);
      const at = yield* startGeneration({ session: null, error: null });
      yield* persist(null, at).pipe(Effect.catch((error) => applyIn(at, (current) => ({ ...current, error: error.message }))));
      if (Option.isNone(accessToken)) return;

      const revokeError = yield* authRequest(Schema.Struct({ success: Schema.Boolean }), { action: "logout" }, {
        accessToken: accessToken.value,
        timeout: REVOKE_TIMEOUT,
      }).pipe(
        Effect.as(null),
        Effect.catch((error) => Effect.succeed(
          `Signed out on this device, but the server session could not be revoked: ${error.message}`,
        )),
      );
      // Keep a keychain error from above when the revoke itself succeeded.
      if (revokeError !== null) yield* applyIn(at, (current) => ({ ...current, error: revokeError }));
    }).pipe(Effect.withSpan("Session.signOut"));

    yield* Effect.forkIn(restore, scope);

    return Session.of({
      changes: SubscriptionRef.changes(state).pipe(
        Stream.map(({ loading, session, error }): AuthState => ({ loading, session, error })),
      ),
      accessToken,
      signIn,
      signOut,
    });
  }));
}
