import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Option, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { vi } from "vite-plus/test";

import type { FakeHandler, FakeRequest } from "../testing/fakeWeb";
import { authState, awaitAuthState, encodeSession, jwt, layerBrowser, layerTestSession, restored, sessionJson, TestKeychain } from "../testing/session";
import { AuthBrowser } from "./AuthBrowser";
import { Session, SESSION_KEY } from "./Session";

vi.mock("expo-secure-store", () => ({}));
vi.mock("expo-web-browser", () => ({}));

const sessionA = sessionJson("a");
const sessionB = sessionJson("b");
const refreshedA = { ...sessionJson("a", "access-token-a-refreshed"), refreshToken: "refresh-token-a-refreshed" };
const flow = { url: "https://auth.example.com/authorize", state: "state-1", codeVerifier: "verifier-1" };

const action = (request: FakeRequest) => (request.body as { action?: string } | undefined)?.action;

/** A web app that answers each auth action; `refresh` waits for the test to answer it. */
const authRoutes = (refresh: Deferred.Deferred<Response>, refreshRequested?: Deferred.Deferred<void>): FakeHandler =>
  (request) => {
    switch (action(request)) {
      case "refresh":
        return Effect.andThen(refreshRequested ? Deferred.succeed(refreshRequested, undefined) : Effect.void, Deferred.await(refresh));
      case "start":
        return Effect.succeed(Response.json(flow));
      case "exchange":
        return Effect.succeed(Response.json(sessionB));
      case "logout":
        return Effect.succeed(Response.json({ success: true }));
      default:
        return Effect.fail(new Error(`Unexpected action: ${String(action(request))}`));
    }
  };

const signedInAs = (keychain: TestKeychain, session: object) =>
  keychain.items.set(SESSION_KEY, JSON.stringify(session));

const currentUser = Effect.map(authState, (state) => state.session?.user.id ?? null);

describe("Session generations", () => {
  it.effect("keeps session B when a refresh started before sign-in fails afterwards", () => {
    const keychain = new TestKeychain();
    signedInAs(keychain, sessionA);
    return Effect.gen(function* () {
      const refresh = yield* Deferred.make<Response>();
      const requested = yield* Deferred.make<void>();
      return yield* Effect.gen(function* () {
        const session = yield* Session;
        assert.strictEqual((yield* restored).session?.user.id, "user-a");

        const refreshing = yield* Effect.forkChild(session.accessToken(true));
        yield* Deferred.await(requested);
        yield* session.signIn;
        assert.strictEqual(yield* currentUser, "user-b");

        yield* Deferred.succeed(refresh, Response.json({ error: "The refresh token is no longer valid." }, { status: 401 }));
        assert.isTrue(Option.isNone(yield* Fiber.join(refreshing)));

        const state = yield* authState;
        assert.strictEqual(state.session?.user.id, "user-b");
        assert.isNull(state.error);
        assert.deepStrictEqual(keychain.storedSession(), sessionB);
      }).pipe(Effect.provide(layerTestSession({ keychain, handler: authRoutes(refresh, requested) })));
    });
  });

  it.effect("does not restore a session when a refresh succeeds after sign-out", () => {
    const keychain = new TestKeychain();
    signedInAs(keychain, sessionA);
    return Effect.gen(function* () {
      const refresh = yield* Deferred.make<Response>();
      const requested = yield* Deferred.make<void>();
      return yield* Effect.gen(function* () {
        const session = yield* Session;
        yield* restored;

        const refreshing = yield* Effect.forkChild(session.accessToken(true));
        yield* Deferred.await(requested);
        yield* session.signOut;
        yield* Deferred.succeed(refresh, Response.json(refreshedA));

        assert.isTrue(Option.isNone(yield* Fiber.join(refreshing)));
        assert.isNull(yield* currentUser);
        assert.isUndefined(keychain.storedSession());
      }).pipe(Effect.provide(layerTestSession({ keychain, handler: authRoutes(refresh, requested) })));
    });
  });

  it.effect("keeps the fresh session persisted when a stale refresh, sign-out, and sign-in interleave", () => {
    const keychain = new TestKeychain();
    signedInAs(keychain, sessionA);
    return Effect.gen(function* () {
      const refresh = yield* Deferred.make<Response>();
      const requested = yield* Deferred.make<void>();
      const reached = yield* Deferred.make<string>();
      const gate = yield* Deferred.make<void>();
      return yield* Effect.gen(function* () {
        const session = yield* Session;
        yield* restored;

        // Refresh A succeeds, but its keychain write stalls before it lands,
        // so sign-out and a fresh sign-in queue their writes behind it.
        const refreshing = yield* Effect.forkChild(session.accessToken(true));
        yield* Deferred.await(requested);
        keychain.holdNextWrite = { reached, gate };
        yield* Deferred.succeed(refresh, Response.json(refreshedA));
        assert.deepStrictEqual(JSON.parse(yield* Deferred.await(reached)), refreshedA);

        const signingOut = yield* Effect.forkChild(session.signOut);
        const signingIn = yield* Effect.forkChild(session.signIn);
        yield* awaitAuthState((state) => state.session?.user.id === "user-b");
        // Give the newer writes every chance to land before the stalled one does.
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });

        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(signingOut);
        yield* Fiber.join(signingIn);
        assert.isTrue(Option.isNone(yield* Fiber.join(refreshing)));

        const state = yield* authState;
        assert.strictEqual(state.session?.user.id, "user-b");
        assert.isNull(state.error);
        assert.deepStrictEqual(keychain.storedSession(), sessionB);
        // The sign-out write was queued behind the stalled one; by its turn a newer sign-in owned the keychain.
        assert.deepStrictEqual(keychain.sessionWrites, [refreshedA, sessionB]);
      }).pipe(Effect.provide(layerTestSession({ keychain, handler: authRoutes(refresh, requested) })));
    });
  });

  it.effect("does not sign in when the user signed out while the browser was open", () => {
    const keychain = new TestKeychain();
    return Effect.gen(function* () {
      const refresh = yield* Deferred.make<Response>();
      const opened = yield* Deferred.make<void>();
      const redirected = yield* Deferred.make<Option.Option<string>>();
      const browser = Layer.succeed(AuthBrowser)(AuthBrowser.of({
        openAuthSession: () => Deferred.succeed(opened, undefined).pipe(Effect.andThen(Deferred.await(redirected))),
      }));
      return yield* Effect.gen(function* () {
        const session = yield* Session;
        yield* restored;

        const signingIn = yield* Effect.forkChild(session.signIn);
        yield* Deferred.await(opened);
        yield* session.signOut;
        yield* Deferred.succeed(redirected, Option.some("autopr://auth/callback?code=code-1&state=state-1"));
        yield* Fiber.join(signingIn);

        assert.isNull(yield* currentUser);
        assert.deepStrictEqual(keychain.sessionWrites, [null]);
      }).pipe(Effect.provide(layerTestSession({ keychain, handler: authRoutes(refresh), browser })));
    });
  });

  it.effect("lets an interrupted keychain write settle before the next one", () => {
    const keychain = new TestKeychain();
    return Effect.gen(function* () {
      const refresh = yield* Deferred.make<Response>();
      const reached = yield* Deferred.make<string>();
      const gate = yield* Deferred.make<void>();
      return yield* Effect.gen(function* () {
        const session = yield* Session;
        yield* restored;

        keychain.holdNextWrite = { reached, gate };
        const signingIn = yield* Effect.forkChild(session.signIn);
        yield* Deferred.await(reached);
        // Interrupting waits for the write in flight, so it runs alongside.
        const interrupting = yield* Effect.forkChild(Fiber.interrupt(signingIn));

        const signingOut = yield* Effect.forkChild(session.signOut);
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(interrupting);
        yield* Fiber.join(signingOut);

        assert.isNull(yield* currentUser);
        assert.deepStrictEqual(keychain.sessionWrites, [sessionB, null]);
        assert.isUndefined(keychain.storedSession());
      }).pipe(Effect.provide(layerTestSession({ keychain, handler: authRoutes(refresh) })));
    });
  });

  it.effect("keeps saving sessions after a keychain write fails", () => {
    const keychain = new TestKeychain();
    keychain.failNextWrite = true;
    return Effect.gen(function* () {
      const refresh = yield* Deferred.make<Response>();
      return yield* Effect.gen(function* () {
        const session = yield* Session;
        yield* restored;

        yield* session.signIn;
        assert.strictEqual((yield* authState).error, "This device's secure storage is unavailable.");
        assert.isUndefined(keychain.storedSession());

        yield* session.signIn;
        assert.isNull((yield* authState).error);
        assert.deepStrictEqual(keychain.storedSession(), sessionB);
      }).pipe(Effect.provide(layerTestSession({ keychain, handler: authRoutes(refresh) })));
    });
  });
});

describe("Session refresh", () => {
  const refreshing = (answer: () => Response) => {
    const requests: FakeRequest[] = [];
    const handler: FakeHandler = (request) => {
      requests.push(request);
      return Effect.succeed(answer());
    };
    return { requests, handler };
  };

  it.effect("refreshes an access token that expires within 90 seconds, and only then", () => {
    const keychain = new TestKeychain();
    signedInAs(keychain, sessionJson("a", jwt(3_600)));
    const { requests, handler } = refreshing(() => Response.json(refreshedA));
    return Effect.gen(function* () {
      const session = yield* Session;
      yield* restored;

      const early = yield* session.accessToken();
      assert.strictEqual(Option.map(early, Redacted.value).pipe(Option.getOrNull), jwt(3_600));
      assert.strictEqual(requests.length, 0);

      yield* TestClock.adjust("3511 seconds");
      const late = yield* session.accessToken();
      assert.strictEqual(Option.map(late, Redacted.value).pipe(Option.getOrNull), "access-token-a-refreshed");
      assert.deepStrictEqual(requests.map((request) => request.body), [{ action: "refresh", refreshToken: "refresh-token-a" }]);
      assert.deepStrictEqual(keychain.storedSession(), refreshedA);
    }).pipe(Effect.provide(layerTestSession({ keychain, handler })));
  });

  it.effect("shares one refresh between concurrent callers", () => {
    const keychain = new TestKeychain();
    signedInAs(keychain, sessionA);
    const { requests, handler } = refreshing(() => Response.json(refreshedA));
    return Effect.gen(function* () {
      const session = yield* Session;
      yield* restored;

      const tokens = yield* Effect.all([session.accessToken(true), session.accessToken(true)], { concurrency: "unbounded" });
      assert.deepStrictEqual(tokens.map((token) => Option.map(token, Redacted.value).pipe(Option.getOrNull)), [
        "access-token-a-refreshed",
        "access-token-a-refreshed",
      ]);
      assert.strictEqual(requests.length, 1);
    }).pipe(Effect.provide(layerTestSession({ keychain, handler })));
  });

  it.effect("signs out when the server rejects the refresh token", () => {
    const keychain = new TestKeychain();
    signedInAs(keychain, sessionA);
    const { handler } = refreshing(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
    return Effect.gen(function* () {
      const session = yield* Session;
      yield* restored;

      assert.isTrue(Option.isNone(yield* session.accessToken(true)));
      const state = yield* authState;
      assert.isNull(state.session);
      assert.strictEqual(state.error, "Your session expired. Sign in again.");
      assert.isUndefined(keychain.storedSession());
    }).pipe(Effect.provide(layerTestSession({ keychain, handler })));
  });

  it.effect("keeps the session when the server cannot be reached", () => {
    const keychain = new TestKeychain();
    signedInAs(keychain, sessionA);
    const { handler } = refreshing(() => Response.json({ error: "Bad gateway" }, { status: 502 }));
    return Effect.gen(function* () {
      const session = yield* Session;
      yield* restored;

      assert.isTrue(Option.isNone(yield* session.accessToken(true)));
      const state = yield* authState;
      assert.strictEqual(state.session?.user.id, "user-a");
      assert.strictEqual(state.error, "Could not reach the server. Check your connection.");
      assert.deepStrictEqual(keychain.storedSession(), sessionA);
    }).pipe(Effect.provide(layerTestSession({ keychain, handler })));
  });
});

describe("Session restore", () => {
  const noRequests: FakeHandler = () => Effect.fail(new Error("no requests expected"));

  it.effect("restores nothing for a stored value that is not a session", () => {
    const keychain = new TestKeychain();
    signedInAs(keychain, { ...sessionA, refreshToken: "" });
    return Effect.gen(function* () {
      const state = yield* restored;
      assert.isNull(state.session);
      assert.isNull(state.error);
    }).pipe(Effect.provide(layerTestSession({ keychain, handler: noRequests })));
  });

  it.effect("reports unreadable JSON", () => {
    const keychain = new TestKeychain();
    keychain.items.set(SESSION_KEY, "{not json");
    return Effect.gen(function* () {
      const state = yield* restored;
      assert.isNull(state.session);
      assert.strictEqual(state.error, "The saved session could not be restored.");
    }).pipe(Effect.provide(layerTestSession({ keychain, handler: noRequests })));
  });

  it.effect("restores a saved session as it was stored", () => {
    const keychain = new TestKeychain();
    signedInAs(keychain, sessionA);
    return Effect.gen(function* () {
      const state = yield* restored;
      assert.deepStrictEqual(state.session && encodeSession(state.session), sessionA);
    }).pipe(Effect.provide(layerTestSession({ keychain, handler: noRequests })));
  });
});

describe("Session sign-in and sign-out", () => {
  it.effect("rejects a redirect whose state does not match and forgets the verifier", () => {
    const keychain = new TestKeychain();
    return Effect.gen(function* () {
      const refresh = yield* Deferred.make<Response>();
      return yield* Effect.gen(function* () {
        const session = yield* Session;
        yield* restored;
        yield* session.signIn;

        const state = yield* authState;
        assert.isNull(state.session);
        assert.strictEqual(state.error, "The sign-in response could not be verified.");
        assert.deepStrictEqual([...keychain.items.keys()], []);
      }).pipe(Effect.provide(layerTestSession({
        keychain,
        handler: authRoutes(refresh),
        browser: layerBrowser(Option.some("autopr://auth/callback?code=code-1&state=forged")),
      })));
    });
  });

  it.effect("does nothing when the browser is dismissed", () => {
    const keychain = new TestKeychain();
    return Effect.gen(function* () {
      const refresh = yield* Deferred.make<Response>();
      return yield* Effect.gen(function* () {
        const session = yield* Session;
        yield* restored;
        yield* session.signIn;

        const state = yield* authState;
        assert.isNull(state.session);
        assert.isNull(state.error);
        assert.strictEqual(keychain.items.size, 0);
      }).pipe(Effect.provide(layerTestSession({ keychain, handler: authRoutes(refresh), browser: layerBrowser(Option.none()) })));
    });
  });

  it.effect("signs out locally even when the server session cannot be revoked", () => {
    const keychain = new TestKeychain();
    signedInAs(keychain, sessionA);
    const revokes: FakeRequest[] = [];
    const handler: FakeHandler = (request) => {
      revokes.push(request);
      return Effect.succeed(Response.json({ error: "Session lookup failed." }, { status: 500 }));
    };
    return Effect.gen(function* () {
      const session = yield* Session;
      yield* restored;
      yield* session.signOut;

      const state = yield* authState;
      assert.isNull(state.session);
      assert.strictEqual(
        state.error,
        "Signed out on this device, but the server session could not be revoked: Session lookup failed.",
      );
      assert.isUndefined(keychain.storedSession());
      assert.strictEqual(revokes[0]?.headers.authorization, "Bearer access-token-a");
    }).pipe(Effect.provide(layerTestSession({ keychain, handler })));
  });
});
