import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { vi } from "vite-plus/test";

import { SESSION_KEY } from "../auth/Session";
import type { FakeHandler, FakeRequest } from "../testing/fakeWeb";
import { layerTestSession, sessionJson, TestKeychain } from "../testing/session";
import { WebApi } from "./WebApi";

vi.mock("expo-secure-store", () => ({}));
vi.mock("expo-web-browser", () => ({}));

const Title = Schema.Struct({ title: Schema.String });

const signedIn = (handler: FakeHandler, options: { signedOut?: boolean } = {}) => {
  const keychain = new TestKeychain();
  if (!options.signedOut) keychain.items.set(SESSION_KEY, JSON.stringify(sessionJson("a")));
  const requests: FakeRequest[] = [];
  const routes: FakeHandler = (request) => {
    requests.push(request);
    if (request.url.pathname === "/api/mobile/auth") {
      return Effect.succeed(Response.json({ ...sessionJson("a", "access-token-refreshed") }));
    }
    return handler(request);
  };
  const layer = WebApi.layer.pipe(Layer.provideMerge(layerTestSession({ keychain, handler: routes })));
  return { requests, layer };
};

const failureOf = <A, E>(effect: Effect.Effect<A, E, WebApi>) => Effect.flip(effect);

describe("WebApi", () => {
  it.effect("refreshes the session on a 401 and retries once with the new token", () => {
    const { requests, layer } = signedIn((request) => Effect.succeed(
      request.headers.authorization === "Bearer access-token-refreshed"
        ? Response.json({ title: "Retried" })
        : Response.json({ error: "Unauthorized" }, { status: 401 }),
    ));
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* WebApi.use((api) => api.get("/api/thread", Title)), { title: "Retried" });
      assert.deepStrictEqual(requests.map((request) => request.url.pathname), ["/api/thread", "/api/mobile/auth", "/api/thread"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("gives up after the retried request is also unauthorized", () => {
    const { requests, layer } = signedIn(() => Effect.succeed(Response.json({ error: "Unauthorized" }, { status: 401 })));
    return Effect.gen(function* () {
      const error = yield* failureOf(WebApi.use((api) => api.get("/api/thread", Title)));
      assert.strictEqual(error.message, "Unauthorized");
      assert.strictEqual(requests.filter((request) => request.url.pathname === "/api/thread").length, 2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("sends nothing when signed out", () => {
    const { requests, layer } = signedIn(() => Effect.succeed(Response.json({ title: "Never" })), { signedOut: true });
    return Effect.gen(function* () {
      const error = yield* failureOf(WebApi.use((api) => api.get("/api/thread", Title)));
      assert.strictEqual(error.reason._tag, "SignedOut");
      assert.strictEqual(requests.length, 0);
    }).pipe(Effect.provide(layer));
  });
});
