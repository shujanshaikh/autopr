import { afterEach, assert, beforeEach, describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Option } from "effect";

import { vi } from "vite-plus/test";

import {
  claimConnectCodeInternal,
  claimRefreshInternal,
  connect,
  forgetRevokedInternal,
  removeInternal,
  saveConnectionInternal,
  saveRefreshedInternal,
  status,
} from "./boatAccounts";
import { freshBoatToken } from "./lib/boatAccount";
import { BoatOAuth, BoatOAuthError, type BoatTokens } from "./lib/boatOAuth";
import { actionContext, fakeActionCtx, fakeBoatOAuth, fakeHttpClient } from "./lib/effect.test-helper";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";

const mutations: Record<string, (ctx: unknown, args: never) => unknown> = {
  "boatAccounts:claimRefreshInternal": handlerOf(claimRefreshInternal),
  "boatAccounts:saveRefreshedInternal": handlerOf(saveRefreshedInternal),
  "boatAccounts:forgetRevokedInternal": handlerOf(forgetRevokedInternal),
  "boatAccounts:saveConnectionInternal": handlerOf(saveConnectionInternal),
  "boatAccounts:removeInternal": handlerOf(removeInternal),
  "boatAccounts:claimConnectCodeInternal": handlerOf(claimConnectCodeInternal),
};

function boatStore(tokens?: Record<string, unknown> | null) {
  const { db, rows } = fakeDb({
    boatAccounts: tokens === undefined ? [] : [{
      authorId: "owner", updatedAt: 1,
      ...(tokens && { tokens: { scope: "exec", accessToken: "boat_old", refreshToken: "boatrt_old", ...tokens } }),
    }],
  });
  const ctx = fakeActionCtx((name, args) => mutations[name]!({ db }, args as never), "owner");
  return { db, ctx, context: actionContext(ctx), account: () => rows("boatAccounts")[0] };
}

const rotated: BoatTokens = { accessToken: "boat_new", refreshToken: "boatrt_new", expiresAt: Date.now() + 3_600_000, scope: "exec" };

describe("Boat token refresh", () => {
  it.effect("hands out a fresh token without calling Boat", () => Effect.gen(function* () {
    const store = boatStore({ expiresAt: Date.now() + 3_600_000 });
    const token = yield* freshBoatToken("owner").pipe(Effect.provide([store.context, fakeBoatOAuth()]));
    assert.deepStrictEqual(Option.map(token, (value) => value.accessToken), Option.some("boat_old"));
  }));

  it.effect("returns nothing for an owner who never connected Boat", () => Effect.gen(function* () {
    const store = boatStore();
    assert.isTrue(Option.isNone(yield* freshBoatToken("owner").pipe(Effect.provide([store.context, fakeBoatOAuth()]))));
  }));

  it.live("refreshes an expiring token once even when two workers ask at the same time", () => Effect.gen(function* () {
    const store = boatStore({ expiresAt: Date.now() + 60_000 });
    const release = yield* Deferred.make<void>();
    const used: string[] = [];
    const oauth = fakeBoatOAuth({
      refresh: (refreshToken) => Effect.sync(() => used.push(refreshToken)).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.as(rotated),
      ),
    });
    const ask = freshBoatToken("owner").pipe(Effect.provide([store.context, oauth]));
    const first = yield* Effect.forkChild(ask);
    const second = yield* Effect.forkChild(ask);
    yield* Effect.sleep("50 millis");
    yield* Deferred.succeed(release, undefined);

    const tokens = [yield* Fiber.join(first), yield* Fiber.join(second)];
    assert.deepStrictEqual(used, ["boatrt_old"]);
    assert.deepStrictEqual(tokens.map((token) => Option.getOrThrow(token).accessToken), ["boat_new", "boat_new"]);
    expect(store.account()?.tokens).toMatchObject({ accessToken: "boat_new", refreshToken: "boatrt_new" });
    assert.isUndefined(store.account()?.refreshLease);
  }));

  it.effect("drops a connection Boat revoked and keeps asking the owner to reconnect instead of using the server key", () => Effect.gen(function* () {
    const store = boatStore({ expiresAt: Date.now() - 1 });
    const oauth = fakeBoatOAuth({ refresh: () => Effect.fail(new BoatOAuthError({ message: "invalid_grant", revoked: true })) });
    const ask = freshBoatToken("owner").pipe(Effect.provide([store.context, oauth]));
    assert.strictEqual((yield* Effect.flip(ask)).message, "Boat is disconnected. Connect Boat again in Settings.");
    assert.isUndefined(store.account()?.tokens);
    assert.strictEqual((yield* Effect.flip(ask)).message, "Boat is disconnected. Connect Boat again in Settings.");
  }));

  it.effect("keeps the connection when Boat refuses a token an earlier, timed-out refresh may have renewed", () => Effect.gen(function* () {
    const store = boatStore({ expiresAt: Date.now() - 1 });
    store.account()!.refreshLease = { id: "earlier-worker", expiresAt: Date.now() - 1 };
    const oauth = fakeBoatOAuth({ refresh: () => Effect.fail(new BoatOAuthError({ message: "invalid_grant", revoked: true })) });
    const ask = freshBoatToken("owner").pipe(Effect.provide([store.context, oauth]));
    const refused = yield* Effect.flip(ask);
    assert.strictEqual(refused.message, "Boat refused a token another request may have just renewed. Try again.");
    expect(store.account()?.tokens).toMatchObject({ refreshToken: "boatrt_old" });
    expect(store.account()?.refreshLease).toMatchObject({ contested: true, settled: true });

    yield* Effect.promise(async () => handlerOf(saveRefreshedInternal)({ db: store.db } as never, {
      authorId: "owner", refreshToken: "boatrt_old", tokens: rotated,
    }));
    expect(store.account()?.tokens).toMatchObject({ refreshToken: "boatrt_new" });
    assert.isUndefined(store.account()?.refreshLease);
  }));

  it.effect("disconnects once a refresh that took over a settled lease is refused too", () => Effect.gen(function* () {
    const store = boatStore({ expiresAt: Date.now() - 1 });
    store.account()!.refreshLease = { id: "earlier-worker", expiresAt: Date.now() - 1, contested: true, settled: true };
    const oauth = fakeBoatOAuth({ refresh: () => Effect.fail(new BoatOAuthError({ message: "invalid_grant", revoked: true })) });
    const refused = yield* Effect.flip(freshBoatToken("owner").pipe(Effect.provide([store.context, oauth])));
    assert.strictEqual(refused.message, "Boat is disconnected. Connect Boat again in Settings.");
    assert.isUndefined(store.account()?.tokens);
  }));

  it.effect("does not report a disconnect it could not record", () => Effect.gen(function* () {
    const store = boatStore({ expiresAt: Date.now() - 1 });
    const ctx = fakeActionCtx((name, args) => {
      if (name === "boatAccounts:forgetRevokedInternal") throw new Error("Convex is unavailable");
      return mutations[name]!({ db: store.db }, args as never);
    }, "owner");
    const oauth = fakeBoatOAuth({ refresh: () => Effect.fail(new BoatOAuthError({ message: "invalid_grant", revoked: true })) });
    const refused = yield* Effect.flip(freshBoatToken("owner").pipe(Effect.provide([actionContext(ctx), oauth])));
    assert.strictEqual(refused.message, "Boat refused a token another request may have just renewed. Try again.");
    expect(store.account()?.tokens).toMatchObject({ refreshToken: "boatrt_old" });
  }));

  it.effect("sends an owner who disconnects back to the server's Boat key", () => Effect.gen(function* () {
    const store = boatStore({ expiresAt: Date.now() + 3_600_000 });
    const removed = yield* Effect.promise(async () => handlerOf(removeInternal)({ db: store.db } as never, { authorId: "owner" }));
    assert.strictEqual(removed, "boatrt_old");
    assert.isUndefined(store.account());
    assert.isTrue(Option.isNone(yield* freshBoatToken("owner").pipe(Effect.provide([store.context, fakeBoatOAuth()]))));
  }));

  it.effect("shows whether the user connected Boat and whether Boat revoked the connection", () => Effect.gen(function* () {
    const statusOf = (store: ReturnType<typeof boatStore>) =>
      Effect.promise(async () => handlerOf(status)({ db: store.db, auth: store.ctx.auth } as never, {}));
    expect(yield* statusOf(boatStore())).toEqual({ connected: false, revoked: false });
    expect(yield* statusOf(boatStore(null))).toEqual({ connected: false, revoked: true });
    expect(yield* statusOf(boatStore({ expiresAt: 1 }))).toMatchObject({ connected: true });
  }));

  it.effect("repeats a refresh whose answer was lost once, with the same token, and keeps the lease if that fails too", () => Effect.gen(function* () {
    const store = boatStore({ expiresAt: Date.now() - 1 });
    const used: string[] = [];
    const lost = (refreshToken: string) => Effect.sync(() => used.push(refreshToken)).pipe(
      Effect.andThen(Effect.fail(new BoatOAuthError({ message: "Boat did not answer in time.", revoked: false }))),
    );
    yield* Effect.flip(freshBoatToken("owner").pipe(Effect.provide([store.context, fakeBoatOAuth({ refresh: lost })])));
    assert.deepStrictEqual(used, ["boatrt_old", "boatrt_old"]);
    expect(store.account()?.tokens).toMatchObject({ refreshToken: "boatrt_old" });
    assert.isDefined(store.account()?.refreshLease);

    const recovered = boatStore({ expiresAt: Date.now() - 1 });
    let attempts = 0;
    const flaky = () => Effect.suspend(() => ++attempts === 1
      ? Effect.fail(new BoatOAuthError({ message: "Boat did not answer in time.", revoked: false }))
      : Effect.succeed(rotated));
    const token = yield* freshBoatToken("owner").pipe(Effect.provide([recovered.context, fakeBoatOAuth({ refresh: flaky })]));
    assert.strictEqual(Option.getOrThrow(token).accessToken, "boat_new");
  }));
});

describe("Boat connect", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([
    ["missing sandbox permissions", "account.read sandbox.read exec"],
    ["no permissions at all", ""],
  ])("refuses a grant with %s and revokes it", async (_case, scope) => {
    vi.stubEnv("BOAT_OAUTH_CLIENT_ID", "boatapp_1");
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      requests.push(url);
      return url.endsWith("/token")
        ? Response.json({ access_token: "boat_a", refresh_token: "boatrt_a", expires_in: 3600, scope })
        : new Response(null, { status: 200 });
    }));
    const store = boatStore();
    const run = handlerOf(connect)(store.ctx, { code: "c", codeVerifier: "v", redirectUri: "https://autopr.dev/api/boat/callback" });
    await expect(run).rejects.toMatchObject({ data: { code: "BOAT_SCOPES_MISSING" } });
    await expect(run).rejects.toThrow(/sandbox\.create/);
    assert.deepStrictEqual(requests, ["https://boat.dev/api/boat/oauth2/token", "https://boat.dev/api/boat/oauth2/revoke"]);
    assert.isUndefined(store.account());
  });
});

describe("Boat connect codes", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("exchanges a code once even when the callback arrives twice", async () => {
    vi.stubEnv("BOAT_OAUTH_CLIENT_ID", "boatapp_1");
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      requests.push(url);
      return url.endsWith("/token")
        ? Response.json({ access_token: "boat_a", refresh_token: "boatrt_a", expires_in: 3600 })
        : Response.json({ user: { login: "octocat", email: null } });
    }));
    const store = boatStore();
    const args = { code: "c", codeVerifier: "v", redirectUri: "https://autopr.dev/api/boat/callback" };
    const results = await Promise.allSettled([handlerOf(connect)(store.ctx, args), handlerOf(connect)(store.ctx, args)]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: { data: { code: "BOAT_CONNECT_USED" } } });
    assert.strictEqual(requests.filter((url) => url.endsWith("/token")).length, 1);
    expect(store.account()?.tokens).toMatchObject({ refreshToken: "boatrt_a" });
  });
});

describe("Boat OAuth client", () => {
  beforeEach(() => {
    vi.stubEnv("BOAT_OAUTH_CLIENT_ID", "boatapp_1");
    vi.stubEnv("BOAT_OAUTH_CLIENT_SECRET", "secret");
  });
  afterEach(() => vi.unstubAllEnvs());

  const boat = (respond: Parameters<typeof fakeHttpClient>[0]) => BoatOAuth.layer.pipe(Layer.provide(fakeHttpClient(respond)));

  it.effect("asks for every scope Autopr's Boat calls need, with PKCE", () => Effect.gen(function* () {
    const url = new URL(yield* BoatOAuth.use((oauth) =>
      oauth.authorizationUrl({ redirectUri: "https://autopr.dev/api/boat/callback", state: "state-1", codeChallenge: "challenge" })));
    assert.strictEqual(url.origin + url.pathname, "https://boat.dev/api/boat/oauth2/authorize");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: "code",
      client_id: "boatapp_1",
      redirect_uri: "https://autopr.dev/api/boat/callback",
      state: "state-1",
      code_challenge: "challenge",
      code_challenge_method: "S256",
    });
    expect(url.searchParams.get("scope")?.split(" ")).toEqual(expect.arrayContaining([
      "sandbox.create", "sandbox.fork", "sandbox.delete-own", "exec", "desktop", "host", "snapshot.read", "snapshot.write",
    ]));
  }).pipe(Effect.provide(boat(() => new Response(null, { status: 500 })))));

  it.effect("exchanges the code with the verifier and client credentials", () => {
    const bodies: URLSearchParams[] = [];
    return Effect.gen(function* () {
      const tokens = yield* BoatOAuth.use((oauth) =>
        oauth.exchangeCode({ code: "code-1", codeVerifier: "verifier", redirectUri: "https://autopr.dev/api/boat/callback" }));
      assert.strictEqual(tokens.accessToken, "boat_a");
      assert.strictEqual(tokens.refreshToken, "boatrt_a");
      assert.strictEqual(tokens.scope, "exec sandbox.read");
      expect(Object.fromEntries(bodies[0]!)).toEqual({
        grant_type: "authorization_code",
        code: "code-1",
        code_verifier: "verifier",
        redirect_uri: "https://autopr.dev/api/boat/callback",
        client_id: "boatapp_1",
        client_secret: "secret",
      });
    }).pipe(Effect.provide(boat(async (url, request) => {
      assert.strictEqual(url.toString(), "https://boat.dev/api/boat/oauth2/token");
      const body = request.body;
      bodies.push(new URLSearchParams(body._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : ""));
      return Response.json({ access_token: "boat_a", refresh_token: "boatrt_a", token_type: "Bearer", expires_in: 3600, scope: "exec sandbox.read" });
    })));
  });

  it.effect("marks a rejected refresh token as revoked", () => Effect.gen(function* () {
    const error = yield* Effect.flip(BoatOAuth.use((oauth) => oauth.refresh("boatrt_gone")));
    assert.isTrue(error.revoked);
    assert.strictEqual(error.message, "used");
  }).pipe(Effect.provide(boat(() => Response.json({ error: "invalid_grant", error_description: "used" }, { status: 400 })))));
});
