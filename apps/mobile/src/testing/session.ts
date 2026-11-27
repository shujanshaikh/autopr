import { Deferred, Effect, Layer, Option, Schema, Stream } from "effect";

import { WebUrl } from "../api/http";
import { AuthBrowser } from "../auth/AuthBrowser";
import { SecureStorage, SecureStorageError } from "../auth/SecureStorage";
import { MobileSession, Session, SESSION_KEY, type AuthState } from "../auth/Session";
import { layerFakeWeb, type FakeHandler } from "./fakeWeb";

export const TEST_WEB_URL = "https://web.test";

/** A session as `/api/mobile/auth` sends it. */
export const sessionJson = (name: string, accessToken = `access-token-${name}`) => ({
  accessToken,
  refreshToken: `refresh-token-${name}`,
  user: { id: `user-${name}`, email: `${name}@example.com`, firstName: null, lastName: null, profilePictureUrl: null },
});

export const encodeSession = Schema.encodeSync(MobileSession);

/** An unsigned JWT that expires at `exp` (epoch seconds). */
export const jwt = (exp: number) => `header.${btoa(JSON.stringify({ exp })).replace(/=+$/, "")}.signature`;

/** The keychain the fake device keeps; tests block or fail its next write. */
export class TestKeychain {
  readonly items = new Map<string, string>();
  /** Every session write that landed, in order: the stored JSON, or null for a removal. */
  readonly sessionWrites: Array<unknown> = [];
  /** The next session write reports its value to `reached`, then waits for `gate` before it lands. */
  holdNextWrite: { readonly reached: Deferred.Deferred<string>; readonly gate: Deferred.Deferred<void> } | undefined;
  failNextWrite = false;

  /** The session JSON stored on the device, if any. */
  storedSession() {
    const stored = this.items.get(SESSION_KEY);
    return stored === undefined ? undefined : JSON.parse(stored);
  }

  readonly layer = Layer.sync(SecureStorage)(() => SecureStorage.of({
    get: (key) => Effect.sync(() => this.items.get(key) ?? null),
    set: (key, value) => Effect.suspend(() => {
      if (this.failNextWrite) {
        this.failNextWrite = false;
        return Effect.fail(new SecureStorageError({ method: "set", key, cause: new Error("keychain locked") }));
      }
      const hold = key === SESSION_KEY ? this.holdNextWrite : undefined;
      if (hold) this.holdNextWrite = undefined;
      const write = () => {
        this.items.set(key, value);
        if (key === SESSION_KEY) this.sessionWrites.push(JSON.parse(value));
      };
      if (!hold) return Effect.sync(write);
      // Like the native keychain, a write that started lands even if its caller is interrupted.
      return Deferred.succeed(hold.reached, value).pipe(
        Effect.andThen(Effect.promise(() => Effect.runPromise(Deferred.await(hold.gate)).then(write))),
      );
    }),
    remove: (key) => Effect.sync(() => {
      this.items.delete(key);
      if (key === SESSION_KEY) this.sessionWrites.push(null);
    }),
  }));
}

/** A browser that redirects back with `redirect`, or is dismissed when it is none. */
export const layerBrowser = (redirect = Option.some("autopr://auth/callback?code=code-1&state=state-1")) =>
  Layer.succeed(AuthBrowser)(AuthBrowser.of({ openAuthSession: () => Effect.succeed(redirect) }));

/** `Session` on a fake keychain, browser, and web app. */
export const layerTestSession = (options: {
  readonly keychain: TestKeychain;
  readonly handler: FakeHandler;
  readonly browser?: Layer.Layer<AuthBrowser>;
}) =>
  Session.layer.pipe(Layer.provideMerge(Layer.mergeAll(
    options.keychain.layer,
    options.browser ?? layerBrowser(),
    layerFakeWeb(options.handler),
    Layer.succeed(WebUrl)(TEST_WEB_URL),
  )));

/** The current auth state. */
export const authState = Session.use((session) =>
  session.changes.pipe(Stream.runHead, Effect.map(Option.getOrThrow)));

/** Waits until the auth state satisfies `predicate`. */
export const awaitAuthState = (predicate: (state: AuthState) => boolean) =>
  Session.use((session) =>
    session.changes.pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow)));

/** Waits until the saved session has been read. */
export const restored = awaitAuthState((state) => !state.loading);
