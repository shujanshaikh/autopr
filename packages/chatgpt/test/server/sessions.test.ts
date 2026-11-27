import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Option, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { ChatGPTOAuth } from "../../src/core/oauth.ts";
import { ChatGPTSessions, SessionStore } from "../../src/server/sessions.ts";
import { httpClientLayer } from "../core/helpers.ts";
import { createMockFetch, createOpenAIMock, jsonResponse, makeAccessToken, testCipherLayer } from "./helpers.ts";

/** Sessions over an inspectable in-memory store, a fixed secret, and `fetch` as OpenAI. */
const sessionsLayer = (fetch: typeof globalThis.fetch) =>
  ChatGPTSessions.layer.pipe(
    Layer.provide([ChatGPTOAuth.layer.pipe(Layer.provide(httpClientLayer(fetch))), testCipherLayer]),
    Layer.provideMerge(SessionStore.layerMemory),
  );

const countCalls = (fetch: ReturnType<typeof createMockFetch>, suffix: string) =>
  fetch.calls.filter((call) => call.url.endsWith(suffix)).length;

describe("ChatGPTSessions", () => {
  it.effect("starts a device login and reuses the code while valid", () => {
    const fetch = createOpenAIMock();
    return Effect.gen(function* () {
      const sessions = yield* ChatGPTSessions;
      assert.strictEqual((yield* sessions.startDeviceLogin("sid")).userCode, "ABCD-1234");
      assert.strictEqual((yield* sessions.startDeviceLogin("sid")).userCode, "ABCD-1234");
      assert.strictEqual(countCalls(fetch, "/deviceauth/usercode"), 1);

      // Once the code expires, a new one is requested.
      yield* TestClock.adjust("16 minutes");
      yield* sessions.startDeviceLogin("sid");
      assert.strictEqual(countCalls(fetch, "/deviceauth/usercode"), 2);
    }).pipe(Effect.provide(sessionsLayer(fetch)));
  });

  it.effect("advances a pending login to authenticated", () => {
    const fetch = createOpenAIMock({ pollsUntilAuthorized: 1 });
    return Effect.gen(function* () {
      const sessions = yield* ChatGPTSessions;
      yield* sessions.startDeviceLogin("sid");
      yield* TestClock.adjust("2 seconds");
      const data = yield* sessions.advance("sid");
      assert.strictEqual(data.status, "authenticated");
      assert.strictEqual(data.user?.email, "savio@result.dev");
      assert.isDefined(data.tokens?.accessToken);
      assert.strictEqual(Option.getOrUndefined(yield* sessions.freshTokens("sid"))?.accountId, "acct_1");
    }).pipe(Effect.provide(sessionsLayer(fetch)));
  });

  it.effect("polls at most once per device interval", () => {
    const fetch = createOpenAIMock({ pollsUntilAuthorized: 5 });
    return Effect.gen(function* () {
      const sessions = yield* ChatGPTSessions;
      yield* TestClock.setTime(1_000);
      yield* sessions.startDeviceLogin("sid");
      yield* sessions.advance("sid"); // first poll allowed (lastPolledAt was 0)
      yield* sessions.advance("sid"); // immediate second call — skipped
      assert.strictEqual(countCalls(fetch, "/deviceauth/token"), 1);
      yield* TestClock.adjust("1 second");
      yield* sessions.advance("sid");
      assert.strictEqual(countCalls(fetch, "/deviceauth/token"), 2);
    }).pipe(Effect.provide(sessionsLayer(fetch)));
  });

  it.effect("expires a pending login once its device code expires", () => {
    const fetch = createOpenAIMock({ pollsUntilAuthorized: 99 });
    return Effect.gen(function* () {
      const sessions = yield* ChatGPTSessions;
      yield* sessions.startDeviceLogin("sid");
      yield* TestClock.adjust("15 minutes");
      const data = yield* sessions.advance("sid");
      assert.strictEqual(data.status, "expired");
      assert.isUndefined(data.device);
    }).pipe(Effect.provide(sessionsLayer(fetch)));
  });

  it.effect("expires pending sessions on a short TTL but keeps authenticated ones", () => {
    const fetch = createOpenAIMock({ pollsUntilAuthorized: 1 });
    return Effect.gen(function* () {
      const sessions = yield* ChatGPTSessions;
      // One session that stays pending, one that authenticates.
      yield* sessions.startDeviceLogin("pending-1");
      yield* sessions.startDeviceLogin("auth-1");
      yield* TestClock.adjust("2 seconds");
      assert.strictEqual((yield* sessions.advance("auth-1")).status, "authenticated");

      // 31 minutes on: the unauthenticated entry is gone even though signed-in
      // sessions live 30 days; the authenticated session still lives.
      yield* TestClock.adjust("31 minutes");
      assert.isTrue(Option.isNone(yield* sessions.load("pending-1")));
      assert.strictEqual(Option.getOrUndefined(yield* sessions.load("auth-1"))?.status, "authenticated");
    }).pipe(Effect.provide(sessionsLayer(fetch)));
  });

  it.effect("deletes a session whose encrypted tokens cannot be decrypted", () => {
    const fetch = createOpenAIMock();
    return Effect.gen(function* () {
      const store = yield* SessionStore;
      const sessions = yield* ChatGPTSessions;
      yield* store.set("sid", { status: "authenticated", tokensCipher: "not-a-valid-ciphertext", createdAt: 1, updatedAt: 1 });
      assert.strictEqual(Option.getOrUndefined(yield* sessions.load("sid"))?.status, "expired");
      assert.isTrue(Option.isNone(yield* store.get("sid")));
    }).pipe(Effect.provide(sessionsLayer(fetch)));
  });

  it.effect("stores tokens only encrypted", () => {
    const fetch = createOpenAIMock();
    return Effect.gen(function* () {
      const store = yield* SessionStore;
      const sessions = yield* ChatGPTSessions;
      yield* sessions.save("sid", {
        status: "authenticated",
        tokens: { accessToken: Redacted.make("secret-access"), refreshToken: Redacted.make("secret-refresh") },
        createdAt: 1,
        updatedAt: 1,
      });
      const stored = JSON.stringify(Option.getOrThrow(yield* store.get("sid")));
      assert.notInclude(stored, "secret-access");
      assert.notInclude(stored, "secret-refresh");
      const tokens = Option.getOrThrow(yield* sessions.load("sid")).tokens;
      assert.strictEqual(tokens && Redacted.value(tokens.accessToken), "secret-access");
    }).pipe(Effect.provide(sessionsLayer(fetch)));
  });

  it.effect("keeps the authenticated session while starting a replacement login", () => {
    const fetch = createOpenAIMock();
    return Effect.gen(function* () {
      const sessions = yield* ChatGPTSessions;
      yield* sessions.save("sid", {
        status: "authenticated",
        tokens: { accessToken: Redacted.make(makeAccessToken(3600)), accountId: "acct_1" },
        user: { accountId: "acct_1", email: "user@example.com", plan: "pro" },
        createdAt: 500,
        updatedAt: 500,
      });
      yield* sessions.startDeviceLogin("sid");
      const session = Option.getOrThrow(yield* sessions.load("sid"));
      assert.strictEqual(session.status, "pending");
      assert.strictEqual(session.tokens?.accountId, "acct_1");
      assert.deepInclude(session.user, { email: "user@example.com", plan: "pro" });
    }).pipe(Effect.provide(sessionsLayer(fetch)));
  });

  it.effect("ends the session when OpenAI rejects its refresh token", () => {
    const fetch = createMockFetch(() => jsonResponse({ error: "refresh_token_reused" }, 400));
    return Effect.gen(function* () {
      const sessions = yield* ChatGPTSessions;
      yield* sessions.save("sid", {
        status: "authenticated",
        tokens: { accessToken: Redacted.make(makeAccessToken(-10)), refreshToken: Redacted.make("rt1") },
        createdAt: 1,
        updatedAt: 1,
      });
      assert.strictEqual((yield* sessions.advance("sid")).status, "expired");
      assert.isTrue(Option.isNone(yield* sessions.load("sid")));
    }).pipe(Effect.provide(sessionsLayer(fetch)));
  });

  it.effect("saves a rotated token even when the caller that started the refresh is interrupted", () => {
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    let started: () => void = () => {};
    const refreshStarted = new Promise<void>((resolve) => (started = resolve));
    const fetch = createMockFetch(async (url) => {
      if (!url.endsWith("/oauth/token")) throw new Error(`unexpected request: ${url}`);
      started();
      await released;
      return jsonResponse({ access_token: makeAccessToken(3600), refresh_token: "rt2" });
    });
    return Effect.gen(function* () {
      const sessions = yield* ChatGPTSessions;
      yield* sessions.save("sid", {
        status: "authenticated",
        tokens: { accessToken: Redacted.make(makeAccessToken(-10)), refreshToken: Redacted.make("rt1"), accountId: "acct_1" },
        createdAt: 1,
        updatedAt: 1,
      });

      const first = yield* Effect.forkChild(sessions.freshTokens("sid"));
      yield* Effect.promise(() => refreshStarted);
      yield* Fiber.interrupt(first);

      const second = yield* Effect.forkChild(sessions.freshTokens("sid"));
      release();
      const tokens = Option.getOrThrow(yield* Fiber.join(second));
      assert.strictEqual(tokens.refreshToken && Redacted.value(tokens.refreshToken), "rt2");
      assert.strictEqual(fetch.calls.length, 1);
      const saved = Option.getOrThrow(yield* sessions.load("sid")).tokens;
      assert.strictEqual(saved?.refreshToken && Redacted.value(saved.refreshToken), "rt2");
    }).pipe(Effect.provide(sessionsLayer(fetch)));
  });
});
