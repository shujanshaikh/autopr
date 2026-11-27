import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { type ChatGPTConfigOptions, layerChatGPTConfig } from "../../src/core/config.ts";
import { ChatGPTOAuth } from "../../src/core/oauth.ts";
import { isAccessTokenExpired } from "../../src/core/tokens.ts";
import {
  bodyOf,
  createMockFetch,
  httpClientLayer,
  jsonResponse,
  makeAccessToken,
  makeIdToken,
} from "./helpers.ts";

const oauthLayer = (fetch: typeof globalThis.fetch, config: ChatGPTConfigOptions = {}) =>
  ChatGPTOAuth.layer.pipe(Layer.provide([httpClientLayer(fetch), layerChatGPTConfig(config)]));

const withOAuth = <A, E>(
  fetch: typeof globalThis.fetch,
  f: (oauth: ChatGPTOAuth["Service"]) => Effect.Effect<A, E>,
  config?: ChatGPTConfigOptions,
) => ChatGPTOAuth.use(f).pipe(Effect.provide(oauthLayer(fetch, config)));

describe("device flow", () => {
  it.effect("requests a device code and normalizes the interval", () =>
    Effect.gen(function* () {
      const fetch = createMockFetch(() =>
        jsonResponse({ device_auth_id: "dev_1", user_code: "ABCD-1234", interval: "5" }),
      );
      yield* TestClock.setTime(1_000);
      const device = yield* withOAuth(fetch, (oauth) => oauth.requestDeviceCode);
      assert.strictEqual(fetch.calls[0]?.url, "https://auth.openai.com/api/accounts/deviceauth/usercode");
      assert.deepStrictEqual(device, {
        deviceAuthId: "dev_1",
        userCode: "ABCD-1234",
        verificationUrl: "https://auth.openai.com/codex/device",
        interval: 5,
        expiresAt: 1_000 + 15 * 60 * 1000,
      });
    }));

  it.effect("surfaces disabled device login as a typed reason", () =>
    Effect.gen(function* () {
      const fetch = createMockFetch(() => new Response("", { status: 404 }));
      const error = yield* Effect.flip(withOAuth(fetch, (oauth) => oauth.requestDeviceCode));
      assert.strictEqual(error.reason._tag, "DeviceCodeDisabled");
    }));

  it.effect("maps malformed device responses to a typed reason", () =>
    Effect.gen(function* () {
      const fetch = createMockFetch(() => new Response("not json", { status: 200 }));
      const error = yield* Effect.flip(withOAuth(fetch, (oauth) => oauth.requestDeviceCode));
      assert.strictEqual(error.reason._tag, "DeviceCodeRequestFailed");
      assert.strictEqual(error.status, 200);
    }));

  it.effect("treats 403/404/429 polls as pending and 200 as authorized", () =>
    Effect.gen(function* () {
      const statuses = [403, 404, 429];
      let call = 0;
      const fetch = createMockFetch(() => {
        const status = statuses[call++];
        if (status !== undefined) return new Response("", { status });
        return jsonResponse({ authorization_code: "ac_1", code_challenge: "chal", code_verifier: "ver" });
      });
      const device = { deviceAuthId: "dev_1", userCode: "ABCD-1234" };

      const results = yield* withOAuth(fetch, (oauth) => Effect.forEach([1, 2, 3, 4], () => oauth.pollDeviceCode(device)));
      assert.deepStrictEqual(results.slice(0, 3), [{ status: "pending" }, { status: "pending" }, { status: "pending" }]);
      const authorized = results[3];
      assert(authorized?.status === "authorized");
      assert.strictEqual(Redacted.value(authorized.authorizationCode), "ac_1");
      assert.strictEqual(Redacted.value(authorized.codeVerifier), "ver");
      assert.strictEqual(authorized.codeChallenge, "chal");
      assert.strictEqual(yield* bodyOf(fetch.calls[0]), JSON.stringify({ device_auth_id: "dev_1", user_code: "ABCD-1234" }));
    }));

  it.effect("answers a pending poll from its status and releases the unread body", () =>
    Effect.gen(function* () {
      let signal: AbortSignal | undefined;
      const fetch = createMockFetch((_url, init) => {
        signal = init?.signal ?? undefined;
        return new Response(new ReadableStream(), { status: 429 });
      });
      const result = yield* withOAuth(fetch, (oauth) => oauth.pollDeviceCode({ deviceAuthId: "d", userCode: "u" }));
      assert.deepStrictEqual(result, { status: "pending" });
      assert.isTrue(signal?.aborted);
    }));
});

describe("token endpoint", () => {
  it.effect("exchanges an authorization code for tokens", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(5_000);
      const fetch = createMockFetch(() =>
        jsonResponse({
          access_token: "at",
          refresh_token: "rt",
          id_token: makeIdToken({ accountId: "acct_9" }),
          expires_in: 3600,
        }),
      );
      const tokens = yield* withOAuth(fetch, (oauth) =>
        oauth.exchangeAuthorizationCode({
          code: Redacted.make("code"),
          codeVerifier: Redacted.make("verifier"),
          redirectUri: "https://auth.openai.com/deviceauth/callback",
        }),
      );
      assert.strictEqual(Redacted.value(tokens.accessToken), "at");
      assert.strictEqual(tokens.refreshToken && Redacted.value(tokens.refreshToken), "rt");
      assert.strictEqual(tokens.accountId, "acct_9");
      assert.strictEqual(tokens.expiresAt, 5_000 + 3600 * 1000);

      const body = yield* bodyOf(fetch.calls[0]);
      assert.include(body, "grant_type=authorization_code");
      assert.include(body, "code_verifier=verifier");
    }));

  it.effect("refreshes tokens and keeps the old refresh token when none is returned", () =>
    Effect.gen(function* () {
      const fetch = createMockFetch(() => jsonResponse({ access_token: "at2", id_token: makeIdToken() }));
      const tokens = yield* withOAuth(fetch, (oauth) => oauth.refreshTokens(Redacted.make("old-refresh")));
      assert.strictEqual(Redacted.value(tokens.accessToken), "at2");
      assert.strictEqual(tokens.refreshToken && Redacted.value(tokens.refreshToken), "old-refresh");
    }));

  it.effect("maps a dead refresh token to RefreshTokenInvalid", () =>
    Effect.gen(function* () {
      const fetch = createMockFetch(() => jsonResponse({ error: "refresh_token_expired" }, 400));
      const error = yield* Effect.flip(withOAuth(fetch, (oauth) => oauth.refreshTokens(Redacted.make("dead"))));
      assert(error.reason._tag === "RefreshTokenInvalid");
      assert.strictEqual(error.reason.error, "refresh_token_expired");
      assert.strictEqual(error.status, 400);
    }));

  it.effect("maps other refresh failures to TokenRefreshFailed", () =>
    Effect.gen(function* () {
      const fetch = createMockFetch(() => jsonResponse({ error: "server_error" }, 500));
      const error = yield* Effect.flip(withOAuth(fetch, (oauth) => oauth.refreshTokens(Redacted.make("x"))));
      assert.strictEqual(error.reason._tag, "TokenRefreshFailed");
    }));

  it.effect("maps malformed token responses to a typed reason", () =>
    Effect.gen(function* () {
      const fetch = createMockFetch(() => new Response("not json", { status: 200 }));
      const error = yield* Effect.flip(withOAuth(fetch, (oauth) => oauth.refreshTokens(Redacted.make("x"))));
      assert.strictEqual(error.reason._tag, "TokenRefreshFailed");
    }));

  it.effect("fails with NetworkError and aborts the request when the deadline passes", () =>
    Effect.gen(function* () {
      let signal: AbortSignal | undefined;
      const fetch = createMockFetch(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            signal = init?.signal ?? undefined;
            signal?.addEventListener("abort", () => reject(signal?.reason), { once: true });
          }),
      );
      const fiber = yield* Effect.forkChild(
        Effect.flip(withOAuth(fetch, (oauth) => oauth.refreshTokens(Redacted.make("x")), { requestTimeout: 10 })),
      );
      yield* TestClock.adjust(10);
      const error = yield* Fiber.join(fiber);
      assert(error.reason._tag === "NetworkError");
      assert.strictEqual((error.reason.cause as Error).name, "TimeoutError");
      assert.isTrue(signal?.aborted);
    }));

  it.effect("ignores a malformed optional field instead of rejecting the response", () =>
    Effect.gen(function* () {
      const fetch = createMockFetch(() => jsonResponse({ access_token: "at", refresh_token: null, expires_in: "soon" }));
      const tokens = yield* withOAuth(fetch, (oauth) => oauth.refreshTokens(Redacted.make("old-refresh")));
      assert.strictEqual(tokens.refreshToken && Redacted.value(tokens.refreshToken), "old-refresh");
      assert.isUndefined(tokens.expiresAt);
    }));

  it.effect("treats valid non-object token JSON as a missing access_token", () =>
    Effect.gen(function* () {
      const fetch = createMockFetch(() => jsonResponse([]));
      const error = yield* Effect.flip(withOAuth(fetch, (oauth) => oauth.refreshTokens(Redacted.make("x"))));
      assert.strictEqual(error.reason._tag, "TokenExchangeFailed");
      assert.strictEqual(error.message, "Token response missing access_token.");
      assert.isUndefined(error.status);
    }));
});

describe("token freshness", () => {
  it("detects expired / soon-to-expire access tokens", () => {
    const tokens = (accessToken: string) => ({ accessToken: Redacted.make(accessToken) });
    assert.isTrue(isAccessTokenExpired(tokens(makeAccessToken(-10)), 0));
    assert.isTrue(isAccessTokenExpired(tokens(makeAccessToken(30)), 0)); // inside the margin
    assert.isFalse(isAccessTokenExpired(tokens(makeAccessToken(3600)), 0));
    assert.isTrue(isAccessTokenExpired(tokens(""), 0));
  });

  it.effect("returns current tokens when still fresh", () =>
    Effect.gen(function* () {
      const fetch = createMockFetch(() => Promise.reject(new Error("should not refresh")));
      const tokens = { accessToken: Redacted.make(makeAccessToken(3600)), refreshToken: Redacted.make("rt"), accountId: "acct_1" };
      const result = yield* withOAuth(fetch, (oauth) => oauth.ensureFresh(tokens));
      assert.isFalse(result.refreshed);
      assert.strictEqual(result.tokens.accessToken, tokens.accessToken);
      assert.strictEqual(fetch.calls.length, 0);
    }));

  it.effect("refreshes once the clock reaches the expiry margin", () =>
    Effect.gen(function* () {
      const fetch = createMockFetch(() =>
        jsonResponse({
          access_token: makeAccessToken(7200),
          refresh_token: "rt2",
          id_token: makeIdToken({ accountId: "acct_2" }),
        }),
      );
      const tokens = { accessToken: Redacted.make(makeAccessToken(3600)), refreshToken: Redacted.make("rt1") };
      const first = yield* withOAuth(fetch, (oauth) => oauth.ensureFresh(tokens));
      assert.isFalse(first.refreshed);

      yield* TestClock.adjust("59 minutes");
      const second = yield* withOAuth(fetch, (oauth) => oauth.ensureFresh(tokens));
      assert.isTrue(second.refreshed);
      assert.strictEqual(second.tokens.accountId, "acct_2");
      assert.strictEqual(second.tokens.refreshToken && Redacted.value(second.tokens.refreshToken), "rt2");
      const body = JSON.parse(yield* bodyOf(fetch.calls[0]));
      assert.deepInclude(body, { grant_type: "refresh_token", refresh_token: "rt1" });
    }));

  it.effect("fails with NotAuthenticated without usable credentials", () =>
    Effect.gen(function* () {
      const fetch = createMockFetch(() => Promise.reject(new Error("unexpected")));
      const missing = yield* Effect.flip(withOAuth(fetch, (oauth) => oauth.ensureFresh(undefined)));
      assert.strictEqual(missing.reason._tag, "NotAuthenticated");

      const expiredOnly = yield* Effect.flip(
        withOAuth(fetch, (oauth) =>
          oauth.ensureFresh({ accessToken: Redacted.make(makeAccessToken(-10)), accountId: "acct_1" }),
        ),
      );
      assert.strictEqual(expiredOnly.reason._tag, "NotAuthenticated");
    }));
});
