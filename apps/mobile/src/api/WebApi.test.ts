import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { vi } from "vite-plus/test";

import { SESSION_KEY } from "../auth/Session";
import type { FakeHandler, FakeRequest } from "../testing/fakeWeb";
import { layerTestSession, sessionJson, TEST_WEB_URL, TestKeychain } from "../testing/session";
import { WebApi } from "./WebApi";

vi.mock("expo-secure-store", () => ({}));
vi.mock("expo-web-browser", () => ({}));

const Title = Schema.Struct({ title: Schema.String });

/** `WebApi` signed in as user A, with `handler` answering every non-auth route. */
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
  it.effect("decodes a JSON answer, sending the bearer token to the web app", () => {
    const { requests, layer } = signedIn(() => Effect.succeed(Response.json({ title: "Fix login", extra: true })));
    return Effect.gen(function* () {
      const api = yield* WebApi;
      const body = yield* api.post("/api/project/p/thread/t", { action: "generate_title" }, Title);

      assert.deepStrictEqual(body, { title: "Fix login" });
      const [request] = requests;
      assert.strictEqual(request?.url.href, `${TEST_WEB_URL}/api/project/p/thread/t`);
      assert.strictEqual(request?.method, "POST");
      assert.strictEqual(request?.headers.authorization, "Bearer access-token-a");
      assert.strictEqual(request?.headers.accept, "application/json");
      assert.deepStrictEqual(request?.body, { action: "generate_title" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails an error status with the body's message", () => {
    const { layer } = signedIn(() => Effect.succeed(Response.json({ error: "Thread not found." }, { status: 404 })));
    return Effect.gen(function* () {
      const error = yield* failureOf(WebApi.use((api) => api.get("/api/thread", Title)));
      assert.strictEqual(error.reason._tag, "ErrorResponse");
      assert.strictEqual(error.message, "Thread not found.");
      assert.isFalse(error.retryable);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps the error body's code, so screens branch on it instead of the message", () => {
    const { layer } = signedIn(() => Effect.succeed(Response.json(
      { code: "GITHUB_NOT_CONNECTED", error: "Could not load the connected GitHub token." },
      { status: 401 },
    )));
    return Effect.gen(function* () {
      const error = yield* failureOf(WebApi.use((api) => api.get("/api/github/repositories", Title)));
      assert.strictEqual(error.reason._tag, "ErrorResponse");
      assert.strictEqual(error.reason._tag === "ErrorResponse" ? error.reason.code : undefined, "GITHUB_NOT_CONNECTED");
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not call a malformed answer retryable", () => {
    const { layer } = signedIn(() => Effect.succeed(Response.json({ wrong: true })));
    return Effect.gen(function* () {
      const error = yield* failureOf(WebApi.use((api) => api.get("/api/thread", Title)));
      assert.strictEqual(error.reason._tag, "InvalidResponse");
      assert.isFalse(error.retryable);
    }).pipe(Effect.provide(layer));
  });

  it.effect("names the status when the error body has no message", () => {
    const { layer } = signedIn(() => Effect.succeed(new Response("<html>", { status: 503 })));
    return Effect.gen(function* () {
      const error = yield* failureOf(WebApi.use((api) => api.get("/api/thread", Title)));
      assert.strictEqual(error.message, "Request failed (503).");
      assert.isTrue(error.retryable);
    }).pipe(Effect.provide(layer));
  });

  it.effect("times out after 30 seconds and aborts the request", () => {
    let aborted = false;
    const { layer } = signedIn(() => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => {
      aborted = true;
    }))));
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(failureOf(WebApi.use((api) => api.get("/api/slow", Title))));
      yield* TestClock.adjust("29 seconds");
      assert.isUndefined(fiber.pollUnsafe());
      yield* TestClock.adjust("1 second");

      const error = yield* Fiber.join(fiber);
      assert.strictEqual(error.reason._tag, "Timeout");
      assert.strictEqual(error.message, "The request timed out. Try again.");
      assert.isTrue(aborted);
    }).pipe(Effect.provide(layer));
  });

  it.effect("waits as long as the server holds a request open without a timeout", () => {
    const { layer } = signedIn(() => Effect.sleep("10 minutes").pipe(Effect.as(Response.json({ title: "Done" }))));
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(WebApi.use((api) => api.get("/api/git", Title, { timeout: null })));
      yield* TestClock.adjust("10 minutes");
      assert.deepStrictEqual(yield* Fiber.join(fiber), { title: "Done" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports a dropped connection as a transport error", () => {
    const { layer } = signedIn(() => Effect.fail(new TypeError("Network request failed")));
    return Effect.gen(function* () {
      const error = yield* failureOf(WebApi.use((api) => api.get("/api/thread", Title)));
      assert.strictEqual(error.reason._tag, "TransportError");
      assert.isTrue(error.retryable);
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects a 2xx body that does not match the schema", () => {
    const { layer } = signedIn(() => Effect.succeed(Response.json({ title: 42 })));
    return Effect.gen(function* () {
      const error = yield* failureOf(WebApi.use((api) => api.get("/api/thread", Title)));
      assert.strictEqual(error.reason._tag, "InvalidResponse");
    }).pipe(Effect.provide(layer));
  });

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
