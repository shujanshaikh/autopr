import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { assert, describe, it } from "@effect/vitest";
import { Clock, ConfigProvider, Duration, Effect, Fiber, Layer, Option, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { beforeEach } from "vite-plus/test";

import { GithubApi, GithubConnectionError } from "./github-api";
import { GithubAccount } from "./github-oauth-server";
import {
  completeGithubAppUserAuthorization,
  disconnectGithubAppUser,
  GithubAppUserOAuth,
  githubAppUserStatus,
  githubAppUserToken,
  GithubRefreshRejected,
  startGithubAppUserAuthorization,
  TURN_TOKEN_MIN_LIFETIME,
  type GithubUserTokenPair,
} from "./github-app-user-server";
import { fakeWorkOSLayer, resetFakeVault } from "./workos-vault-store.fake";

beforeEach(() => {
  resetFakeVault();
});

const HOUR = 60 * 60 * 1000;
const user = { id: "user-1", firstName: "Ada", lastName: "Lovelace", email: "ada@example.com" };

function harness(options: { accessLifetime: number; refresh?: "ok" | "rejected"; refreshDelay?: Duration.Input; revoke?: "ok" | "fails"; revokeDelay?: Duration.Input }) {
  const refreshes: string[] = [];
  const revoked: string[] = [];
  let exchanges = 0;
  const pair = (suffix: string, lifetime: number) => Effect.map(Clock.currentTimeMillis, (now): GithubUserTokenPair => ({
    accessToken: `ghu_${suffix}`,
    accessTokenExpiresAt: now + lifetime,
    refreshToken: `ghr_${suffix}`,
    refreshTokenExpiresAt: now + 4_000 * HOUR,
  }));
  const layer = Layer.mergeAll(
    fakeWorkOSLayer,
    Layer.succeed(GithubAppUserOAuth, GithubAppUserOAuth.of({
      authorizeUrl: (state) => Effect.succeed(`https://github.com/login/oauth/authorize?state=${state}`),
      exchangeCode: () => Effect.suspend(() => {
        exchanges += 1;
        return pair(exchanges === 1 ? "first" : `reconnected${exchanges}`, options.accessLifetime);
      }),
      refresh: (refreshToken) => Effect.suspend(() => {
        refreshes.push(refreshToken);
        const reply = refreshes.length > 1 || options.refresh === "rejected"
          ? Effect.fail(new GithubRefreshRejected({ message: "The refresh token passed is incorrect or expired." }))
          : pair("second", 8 * HOUR);
        return options.refreshDelay ? Effect.andThen(Effect.sleep(options.refreshDelay), reply) : reply;
      }),
      revoke: (accessToken) => options.revoke === "fails"
        ? Effect.fail(new GithubConnectionError({ message: "GitHub did not revoke the authorization (HTTP 422)." }))
        : Effect.andThen(Effect.sleep(options.revokeDelay ?? 0), Effect.sync(() => void revoked.push(accessToken))),
    })),
    Layer.mock(GithubApi)({
      userIdentity: () => Effect.succeed({ username: "ada", name: "Ada Lovelace", email: "ada@example.com" }),
    }),
  );
  const connect = Effect.gen(function* () {
    const url = yield* startGithubAppUserAuthorization(user.id, "https://autopr.app/api/github/authorize/callback", "https://autopr.app/dashboard");
    const state = new URL(url).searchParams.get("state")!;
    return yield* completeGithubAppUserAuthorization(user, { code: "code-1", state, redirectUri: "https://autopr.app/api/github/authorize/callback" });
  });
  return { layer, refreshes, revoked, connect };
}

describe("GitHub App user connection", () => {
  it.effect("connects once and reuses a token that outlives the turn without refreshing", () => {
    const { layer, refreshes, connect } = harness({ accessLifetime: 8 * HOUR });
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* connect, { login: "ada", returnTo: "https://autopr.app/dashboard" });
      assert.deepStrictEqual(yield* githubAppUserStatus(user.id), { status: "connected", login: "ada" });
      const token = yield* githubAppUserToken(user.id, TURN_TOKEN_MIN_LIFETIME);
      assert.strictEqual(Option.getOrUndefined(token)?.accessToken, "ghu_first");
      assert.deepStrictEqual(refreshes, []);
    }).pipe(Effect.provide(layer));
  });

  it.effect("refreshes a token that would expire during the turn and keeps the rotated refresh token", () => {
    const { layer, refreshes, connect } = harness({ accessLifetime: 20 * 60 * 1000 });
    return Effect.gen(function* () {
      yield* connect;
      const token = yield* githubAppUserToken(user.id, TURN_TOKEN_MIN_LIFETIME);
      assert.strictEqual(Option.getOrUndefined(token)?.accessToken, "ghu_second");
      assert.strictEqual(Option.getOrUndefined(yield* githubAppUserToken(user.id, TURN_TOKEN_MIN_LIFETIME))?.refreshToken, "ghr_second");
      assert.deepStrictEqual(refreshes, ["ghr_first"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("asks the user to reconnect when GitHub rejects the refresh token, instead of failing the turn", () => {
    const { layer, connect } = harness({ accessLifetime: 20 * 60 * 1000, refresh: "rejected" });
    return Effect.gen(function* () {
      yield* connect;
      assert.isTrue(Option.isNone(yield* githubAppUserToken(user.id, TURN_TOKEN_MIN_LIFETIME)));
      assert.deepStrictEqual(yield* githubAppUserStatus(user.id), { status: "reconnect", login: "ada" });
      assert.isTrue(Option.isNone(yield* githubAppUserToken(user.id, Duration.minutes(5))));
    }).pipe(Effect.provide(layer));
  });

  it.live("lets only one caller refresh at a time, so a racing turn never sees the spent refresh token", () => {
    const { layer, refreshes, connect } = harness({ accessLifetime: 20 * 60 * 1000, refreshDelay: "100 millis" });
    return Effect.gen(function* () {
      yield* connect;
      const tokens = yield* Effect.all([
        githubAppUserToken(user.id, TURN_TOKEN_MIN_LIFETIME),
        githubAppUserToken(user.id, TURN_TOKEN_MIN_LIFETIME),
      ], { concurrency: "unbounded" });
      assert.deepStrictEqual(tokens.map((token) => Option.getOrUndefined(token)?.accessToken), ["ghu_second", "ghu_second"]);
      assert.deepStrictEqual(refreshes, ["ghr_first"]);
      assert.deepStrictEqual(yield* githubAppUserStatus(user.id), { status: "connected", login: "ada" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("revokes with a fresh token on disconnect and forgets the connection only after GitHub confirms", () => {
    const expired = harness({ accessLifetime: 0 });
    const failing = harness({ accessLifetime: 8 * HOUR, revoke: "fails" });
    return Effect.gen(function* () {
      yield* expired.connect;
      yield* disconnectGithubAppUser(user.id);
      assert.deepStrictEqual(expired.revoked, ["ghu_second"]);
      assert.deepStrictEqual(yield* githubAppUserStatus(user.id), { status: "disconnected" });

      yield* failing.connect.pipe(Effect.provide(failing.layer));
      const failure = yield* Effect.flip(disconnectGithubAppUser(user.id).pipe(Effect.provide(failing.layer)));
      assert.strictEqual(failure._tag, "GithubConnectionError");
      assert.deepStrictEqual(yield* githubAppUserStatus(user.id), { status: "connected", login: "ada" });
    }).pipe(Effect.provide(expired.layer));
  });

  it.live("never lets a slow refresh overwrite a reconnect that landed while it ran", () => {
    const { layer, connect } = harness({ accessLifetime: 20 * 60 * 1000, refreshDelay: "300 millis" });
    return Effect.gen(function* () {
      yield* connect;
      const refreshing = yield* Effect.forkChild(Effect.exit(githubAppUserToken(user.id, TURN_TOKEN_MIN_LIFETIME)));
      yield* Effect.sleep("50 millis");
      yield* connect;
      yield* Fiber.join(refreshing);
      const token = yield* githubAppUserToken(user.id, Duration.minutes(5));
      assert.strictEqual(Option.getOrUndefined(token)?.accessToken, "ghu_reconnected2");
    }).pipe(Effect.provide(layer));
  });

  it.live("waits for a refresh in flight before disconnecting, then revokes the new token", () => {
    const { layer, revoked, connect } = harness({ accessLifetime: 20 * 60 * 1000, refreshDelay: "200 millis" });
    return Effect.gen(function* () {
      yield* connect;
      const refreshing = yield* Effect.forkChild(githubAppUserToken(user.id, TURN_TOKEN_MIN_LIFETIME));
      yield* Effect.sleep("50 millis");
      yield* disconnectGithubAppUser(user.id);
      yield* Fiber.join(refreshing);
      assert.deepStrictEqual(revoked, ["ghu_second"]);
      assert.deepStrictEqual(yield* githubAppUserStatus(user.id), { status: "disconnected" });
    }).pipe(Effect.provide(layer));
  });

  it.live("keeps a reconnect that lands while a disconnect is revoking the old grant", () => {
    const { layer, revoked, connect } = harness({ accessLifetime: 8 * HOUR, revokeDelay: "200 millis" });
    return Effect.gen(function* () {
      yield* connect;
      const disconnecting = yield* Effect.forkChild(disconnectGithubAppUser(user.id));
      yield* Effect.sleep("50 millis");
      yield* connect;
      yield* Fiber.join(disconnecting);
      assert.deepStrictEqual(revoked, ["ghu_first"]);
      assert.deepStrictEqual(yield* githubAppUserStatus(user.id), { status: "connected", login: "ada" });
      const kept = Option.getOrUndefined(yield* githubAppUserToken(user.id, Duration.minutes(5)))?.accessToken;
      assert.strictEqual(kept, "ghu_reconnected2");
      assert.notInclude(revoked, kept);
    }).pipe(Effect.provide(layer));
  });

  it.effect("is the token every server-side GitHub call uses once connected", () => {
    const { layer, connect } = harness({ accessLifetime: 8 * HOUR });
    return Effect.gen(function* () {
      yield* connect;
      const token = yield* GithubAccount.use((account) => account.oauthToken(user.id));
      assert.strictEqual(Redacted.value(token), "ghu_first");
    }).pipe(Effect.provide(GithubAccount.layer.pipe(Layer.provideMerge(layer), Layer.provide(FetchHttpClient.layer))));
  });

  it.effect("asks the user to connect, or reconnect, in Settings when there is no usable GitHub connection", () => {
    const { layer, connect } = harness({ accessLifetime: 60 * 1000, refresh: "rejected" });
    const account = GithubAccount.layer.pipe(Layer.provideMerge(layer), Layer.provide(FetchHttpClient.layer));
    return Effect.gen(function* () {
      const missing = yield* Effect.flip(GithubAccount.use((github) => github.oauthToken(user.id)));
      assert.strictEqual(missing.message, "Connect GitHub in Settings to continue.");
      yield* connect;
      const expired = yield* Effect.flip(GithubAccount.use((github) => github.oauthToken(user.id)));
      assert.strictEqual(expired.message, "Reconnect GitHub in Settings to continue.");
    }).pipe(Effect.provide(account));
  });

  it.effect("refuses a callback whose state was started by another user", () => {
    const { layer } = harness({ accessLifetime: 8 * HOUR });
    return Effect.gen(function* () {
      const url = yield* startGithubAppUserAuthorization("attacker", "https://autopr.app/cb", "https://autopr.app/dashboard");
      const state = new URL(url).searchParams.get("state")!;
      const failure = yield* Effect.flip(completeGithubAppUserAuthorization(user, { code: "code-1", state, redirectUri: "https://autopr.app/cb" }));
      assert.strictEqual(failure._tag, "GithubConnectionError");
      assert.deepStrictEqual(yield* githubAppUserStatus(user.id), { status: "disconnected" });
    }).pipe(Effect.provide(layer));
  });
});

describe("GitHub App user OAuth calls", () => {
  const requests: Array<{ url: string; method: string; body: string }> = [];
  const reply = (url: string) => {
    if (url.endsWith("/login/oauth/access_token")) return Response.json({ error: "bad_refresh_token", error_description: "The refresh token passed is incorrect or expired." });
    if (url.endsWith("/applications/Iv1.client/token")) {
      return new Response(null, { status: requests.filter((request) => request.url === url).length > 1 ? 422 : 204 });
    }
    return new Response(null, { status: 404 });
  };
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    const body = init?.body;
    requests.push({ url, method: init?.method ?? "GET", body: body instanceof Uint8Array ? new TextDecoder().decode(body) : typeof body === "string" ? body : "" });
    return reply(url);
  });
  const oauthLayer = GithubAppUserOAuth.layer.pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchMock as typeof fetch)),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ GITHUB_APP_CLIENT_ID: "Iv1.client", GITHUB_APP_CLIENT_SECRET: "secret" }))),
  );

  it.effect("revokes only the one token it holds, never the whole grant, and reports GitHub refusing", () => Effect.gen(function* () {
    const oauth = yield* GithubAppUserOAuth;
    const rejected = yield* Effect.flip(oauth.refresh("ghr_spent"));
    assert.strictEqual(rejected._tag, "GithubRefreshRejected");

    yield* oauth.revoke("ghu_old");
    assert.deepInclude(requests[1], { url: "https://api.github.com/applications/Iv1.client/token", method: "DELETE", body: JSON.stringify({ access_token: "ghu_old" }) });
    const refused = yield* Effect.flip(oauth.revoke("ghu_old"));
    assert.strictEqual(refused._tag, "GithubConnectionError");
  }).pipe(Effect.provide(oauthLayer)));
});
