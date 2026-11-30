import "@tanstack/react-start/server-only";

import { Clock, Context, Duration, Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { GithubApi, GithubConnectionError, GithubRequestError } from "#/lib/github-api";
import { optionalEnv } from "#/lib/workos-client";
import { vaultStore } from "#/lib/workos-vault-store";

export const TURN_TOKEN_MIN_LIFETIME = Duration.minutes(30);
const API_TOKEN_MIN_LIFETIME = Duration.minutes(5);

const TokenBody = Schema.Struct({
  access_token: Schema.optionalKey(Schema.String),
  expires_in: Schema.optionalKey(Schema.Number),
  refresh_token: Schema.optionalKey(Schema.String),
  refresh_token_expires_in: Schema.optionalKey(Schema.Number),
  error: Schema.optionalKey(Schema.String),
  error_description: Schema.optionalKey(Schema.String),
});

export interface GithubUserTokenPair {
  readonly accessToken: string;
  readonly accessTokenExpiresAt: number;
  readonly refreshToken: string;
  readonly refreshTokenExpiresAt: number;
}

class GithubTokenRejected extends Schema.TaggedError<GithubTokenRejected>()("GithubTokenRejected", {
  code: Schema.String,
  message: Schema.String,
}) {}

export class GithubRefreshRejected extends Schema.TaggedError<GithubRefreshRejected>()("GithubRefreshRejected", {
  message: Schema.String,
}) {}

const GithubAppUserGrant = Schema.Struct({
  accessToken: Schema.String,
  accessTokenExpiresAt: Schema.Number,
  refreshToken: Schema.String,
  refreshTokenExpiresAt: Schema.Number,
  login: Schema.String,
  name: Schema.String,
  email: Schema.String,
  reconnect: Schema.optionalKey(Schema.Boolean),
  refreshClaim: Schema.optionalKey(Schema.Struct({ id: Schema.String, until: Schema.Number })),
});
type GithubAppUserGrant = typeof GithubAppUserGrant.Type;

const grants = vaultStore("github-app-user", GithubAppUserGrant);
const authorizeStates = vaultStore("github-app-user-state", Schema.Struct({ userId: Schema.String, returnTo: Schema.String }));
const AUTHORIZE_STATE_TTL = Duration.minutes(10);

export class GithubAppUserOAuth extends Context.Service<GithubAppUserOAuth, {
  authorizeUrl(state: string, redirectUri: string): Effect.Effect<string, GithubConnectionError>;
  exchangeCode(code: string, redirectUri: string): Effect.Effect<GithubUserTokenPair, GithubConnectionError | GithubRequestError>;
  refresh(refreshToken: string): Effect.Effect<GithubUserTokenPair, GithubConnectionError | GithubRequestError | GithubRefreshRejected>;
  revoke(accessToken: string): Effect.Effect<void, GithubConnectionError | GithubRequestError>;
}>()("@autopr/web/lib/github-app-user-server/GithubAppUserOAuth") {
  static readonly layer = Layer.effect(GithubAppUserOAuth, Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const clientId = yield* optionalEnv("GITHUB_APP_CLIENT_ID");
    const clientSecret = Option.map(yield* optionalEnv("GITHUB_APP_CLIENT_SECRET"), Redacted.make);

    const credentials = Option.isSome(clientId) && Option.isSome(clientSecret)
      ? Effect.succeed({ clientId: clientId.value, clientSecret: clientSecret.value })
      : Effect.fail(new GithubConnectionError({
          message: "Signing the agent in to GitHub is not configured. Set GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET.",
        }));

    const tokenRequest = Effect.fnUntraced(function* (grant: Record<string, string>) {
      const { clientId, clientSecret } = yield* credentials;
      const response = yield* client.execute(
        HttpClientRequest.post("https://github.com/login/oauth/access_token").pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bodyUrlParams({ ...grant, client_id: clientId, client_secret: Redacted.value(clientSecret) }),
        ),
      ).pipe(Effect.catchTag("HttpClientError", (cause) => Effect.fail(new GithubRequestError({ message: cause.message, cause }))));
      const body = yield* HttpClientResponse.schemaBodyJson(TokenBody)(response).pipe(
        Effect.mapError((cause) => new GithubRequestError({ message: "GitHub returned an unexpected token response.", cause })),
      );
      const { access_token, refresh_token, expires_in, refresh_token_expires_in } = body;
      if (body.error) return yield* new GithubTokenRejected({ code: body.error, message: body.error_description ?? body.error });
      if (!access_token) return yield* new GithubTokenRejected({ code: "no_token", message: "GitHub did not issue a token." });
      if (!refresh_token || !expires_in || !refresh_token_expires_in) {
        return yield* new GithubTokenRejected({
          code: "non_expiring",
          message: "Turn on \"Expire user authorization tokens\" for the Autopr GitHub App, then connect GitHub again.",
        });
      }
      const now = yield* Clock.currentTimeMillis;
      const pair: GithubUserTokenPair = {
        accessToken: access_token,
        accessTokenExpiresAt: now + expires_in * 1000,
        refreshToken: refresh_token,
        refreshTokenExpiresAt: now + refresh_token_expires_in * 1000,
      };
      return pair;
    });

    return GithubAppUserOAuth.of({
      authorizeUrl: (state, redirectUri) => Effect.map(credentials, ({ clientId }) => {
        const url = new URL("https://github.com/login/oauth/authorize");
        url.searchParams.set("client_id", clientId);
        url.searchParams.set("redirect_uri", redirectUri);
        url.searchParams.set("state", state);
        return url.toString();
      }),
      exchangeCode: (code, redirectUri) => tokenRequest({ code, redirect_uri: redirectUri }).pipe(
        Effect.catchTag("GithubTokenRejected", (error) => Effect.fail(new GithubConnectionError({ message: error.message }))),
      ),
      refresh: (refreshToken) => tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken }).pipe(
        Effect.catchTag("GithubTokenRejected", (error) => Effect.fail(error.code === "bad_refresh_token"
          ? new GithubRefreshRejected({ message: error.message })
          : new GithubConnectionError({ message: error.message }))),
      ),
      revoke: Effect.fn("GithubAppUserOAuth.revoke")(function* (accessToken) {
        const { clientId, clientSecret } = yield* credentials;
        const response = yield* client.execute(
          HttpClientRequest.delete(`https://api.github.com/applications/${encodeURIComponent(clientId)}/token`).pipe(
            HttpClientRequest.acceptJson,
            HttpClientRequest.basicAuth(clientId, Redacted.value(clientSecret)),
            HttpClientRequest.bodyJsonUnsafe({ access_token: accessToken }),
          ),
        ).pipe(Effect.catchTag("HttpClientError", (cause) => Effect.fail(new GithubRequestError({ message: cause.message, cause }))));
        if (response.status !== 204) {
          return yield* new GithubConnectionError({ message: `GitHub did not revoke the token (HTTP ${response.status}).` });
        }
      }),
    });
  }));
}

export const startGithubAppUserAuthorization = Effect.fn("startGithubAppUserAuthorization")(function* (
  userId: string,
  redirectUri: string,
  returnTo: string,
) {
  const state = crypto.randomUUID();
  yield* authorizeStates.set(state, { userId, returnTo }, AUTHORIZE_STATE_TTL);
  return yield* GithubAppUserOAuth.use((oauth) => oauth.authorizeUrl(state, redirectUri));
});

export const completeGithubAppUserAuthorization = Effect.fn("completeGithubAppUserAuthorization")(function* (
  user: { id: string; firstName?: string | null; lastName?: string | null; email?: string | null },
  input: { code: string; state: string; redirectUri: string },
) {
  const state = yield* authorizeStates.take(input.state);
  if (Option.isNone(state) || state.value.userId !== user.id) {
    return yield* new GithubConnectionError({ message: "This GitHub authorization expired or belongs to another session. Start again." });
  }
  const { code, redirectUri } = input;
  const pair = yield* GithubAppUserOAuth.use((oauth) => oauth.exchangeCode(code, redirectUri));
  const identity = yield* GithubApi.use((github) => github.userIdentity(user, Redacted.make(pair.accessToken)));
  const now = yield* Clock.currentTimeMillis;
  yield* grants.set(user.id, { ...pair, login: identity.username, name: identity.name, email: identity.email }, pair.refreshTokenExpiresAt - now);
  return { login: identity.username, returnTo: state.value.returnTo };
});

export const githubAppUserStatus = Effect.fn("githubAppUserStatus")(function* (userId: string) {
  const grant = yield* grants.get(userId);
  if (Option.isNone(grant)) return { status: "disconnected" as const };
  return { status: grant.value.reconnect ? "reconnect" as const : "connected" as const, login: grant.value.login };
});

const REFRESH_LEASE = Duration.seconds(30);
const REFRESH_POLL = Duration.millis(500);
const REFRESH_WAIT_ATTEMPTS = 80;
const REFRESH_TIMEOUT = Duration.seconds(15);

const lasts = (grant: GithubAppUserGrant, now: number, lifetime: Duration.Duration) =>
  grant.accessTokenExpiresAt - now >= Duration.toMillis(lifetime);

const usable = (grant: Option.Option<GithubAppUserGrant>) =>
  Option.filter(grant, (value) => !value.reconnect);

const claimActive = (grant: GithubAppUserGrant, now: number) => (grant.refreshClaim?.until ?? 0) > now;

const released = ({ refreshClaim: _claim, ...grant }: GithubAppUserGrant): GithubAppUserGrant => grant;

class GithubGrantSuperseded extends Schema.TaggedError<GithubGrantSuperseded>()("GithubGrantSuperseded", {
  message: Schema.String,
}) {}

const busy = () => new GithubConnectionError({ message: "GitHub is still updating your connection. Try again in a moment." });

const acquireClaim = Effect.fnUntraced(function* (userId: string, needed: (grant: GithubAppUserGrant, now: number) => boolean) {
  for (let attempt = 0; attempt < REFRESH_WAIT_ATTEMPTS; attempt += 1) {
    const current = usable(yield* grants.get(userId));
    const now = yield* Clock.currentTimeMillis;
    if (Option.isNone(current) || !needed(current.value, now)) return { claimed: false as const, grant: current };
    if (claimActive(current.value, now)) {
      yield* Effect.sleep(REFRESH_POLL);
      continue;
    }
    const claim = { id: crypto.randomUUID(), until: now + Duration.toMillis(REFRESH_LEASE) };
    const latest = yield* grants.update(userId, (stored) => Option.match(usable(stored), {
      onNone: () => Effect.fail(new GithubGrantSuperseded({ message: "The GitHub connection was removed or needs reconnecting." })),
      onSome: (grant) => Effect.succeed(!needed(grant, now) || claimActive(grant, now)
        ? { value: grant, ttl: grant.refreshTokenExpiresAt - now }
        : { value: { ...grant, refreshClaim: claim }, ttl: grant.refreshTokenExpiresAt - now }),
    })).pipe(
      Effect.map(Option.some),
      Effect.catchTag("GithubGrantSuperseded", () => Effect.succeedNone),
    );
    if (Option.isNone(latest)) return { claimed: false as const, grant: latest };
    if (latest.value.refreshClaim?.id === claim.id) return { claimed: true as const, grant: latest.value, claimId: claim.id };
  }
  return yield* busy();
});

const ownsClaim = (stored: Option.Option<GithubAppUserGrant>, claimId: string) =>
  Option.isSome(stored) && stored.value.refreshClaim?.id === claimId;

const finishClaim = (userId: string, claimId: string, next: GithubAppUserGrant) => Effect.flatMap(Clock.currentTimeMillis, (now) =>
  grants.update(userId, (stored) => ownsClaim(stored, claimId)
    ? Effect.succeed({ value: released(next), ttl: next.refreshTokenExpiresAt - now })
    : Effect.fail(new GithubGrantSuperseded({ message: "Another update replaced this GitHub connection." }))));

const refreshUnderClaim = Effect.fnUntraced(function* (userId: string, claimId: string, claimed: GithubAppUserGrant) {
  const refreshed = yield* GithubAppUserOAuth.use((oauth) => oauth.refresh(claimed.refreshToken)).pipe(
    Effect.timeoutOrElse({ duration: REFRESH_TIMEOUT, orElse: () => Effect.fail(busy()) }),
    Effect.map(Option.some),
    Effect.catchTag("GithubRefreshRejected", () => Effect.succeedNone),
    Effect.onError(() => finishClaim(userId, claimId, claimed).pipe(Effect.ignore)),
  );
  const next = Option.match(refreshed, {
    onNone: (): GithubAppUserGrant => ({ ...claimed, accessToken: "", refreshToken: "", reconnect: true }),
    onSome: (pair): GithubAppUserGrant => ({ ...claimed, ...pair }),
  });
  return yield* finishClaim(userId, claimId, next).pipe(
    Effect.catchTag("GithubGrantSuperseded", () => Effect.fail(busy())),
  );
});

export const githubAppUserToken = Effect.fn("githubAppUserToken")(function* (
  userId: string,
  lifetime: Duration.Duration = API_TOKEN_MIN_LIFETIME,
) {
  const acquired = yield* acquireClaim(userId, (grant, now) => !lasts(grant, now, lifetime));
  if (!acquired.claimed) return acquired.grant;
  return usable(Option.some(yield* refreshUnderClaim(userId, acquired.claimId, acquired.grant)));
});

const REVOKE_MARGIN = Duration.seconds(5);

const keepUnderClaim = Effect.fnUntraced(function* (userId: string, claimId: string, grant: GithubAppUserGrant) {
  const kept = yield* grants.update(userId, (stored) => Effect.flatMap(Clock.currentTimeMillis, (now) => ownsClaim(stored, claimId)
    ? Effect.succeed({
        value: { ...grant, refreshClaim: { id: claimId, until: now + Duration.toMillis(REFRESH_LEASE) } },
        ttl: grant.refreshTokenExpiresAt - now,
      })
    : Effect.fail(busy())));
  const remaining = (kept.refreshClaim?.until ?? 0) - (yield* Clock.currentTimeMillis);
  if (remaining < Duration.toMillis(Duration.sum(REFRESH_TIMEOUT, REVOKE_MARGIN))) return yield* busy();
  return kept;
});

const forgetClaimed = (userId: string, claimId: string) =>
  grants.removeIf(userId, (stored) => stored.refreshClaim?.id === claimId);

export const disconnectGithubAppUser = Effect.fn("disconnectGithubAppUser")(function* (userId: string) {
  const acquired = yield* acquireClaim(userId, () => true);
  if (!acquired.claimed) {
    yield* grants.removeIf(userId, (stored) => stored.reconnect === true);
    return;
  }
  const { claimId } = acquired;
  const release = (grant: GithubAppUserGrant) => finishClaim(userId, claimId, grant).pipe(Effect.ignore);
  let grant = acquired.grant;
  if (!lasts(grant, yield* Clock.currentTimeMillis, Duration.minutes(1))) {
    const refreshed = yield* GithubAppUserOAuth.use((oauth) => oauth.refresh(grant.refreshToken)).pipe(
      Effect.timeoutOrElse({ duration: REFRESH_TIMEOUT, orElse: () => Effect.fail(busy()) }),
      Effect.map(Option.some),
      Effect.catchTag("GithubRefreshRejected", () => Effect.succeedNone),
      Effect.onError(() => release(grant)),
    );
    if (Option.isNone(refreshed)) {
      yield* forgetClaimed(userId, claimId);
      return;
    }
    grant = { ...grant, ...refreshed.value };
  }
  const revoking = yield* keepUnderClaim(userId, claimId, grant).pipe(Effect.onError(() => release(grant)));
  yield* GithubAppUserOAuth.use((oauth) => oauth.revoke(revoking.accessToken)).pipe(
    Effect.timeoutOrElse({ duration: REFRESH_TIMEOUT, orElse: () => Effect.fail(busy()) }),
    Effect.onError(() => release(revoking)),
  );
  yield* forgetClaimed(userId, claimId);
});
