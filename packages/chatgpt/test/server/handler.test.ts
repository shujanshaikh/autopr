import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import { ChatGPTHandler } from "../../src/server/handler.ts";
import {
  BASE,
  cookieFrom,
  createMockFetch,
  createOpenAIMock,
  handlerLayer,
  jsonResponse,
  makeIdToken,
  makeJwt,
  postResponses,
  readJson,
  send,
  signIn,
} from "./helpers.ts";

const countCalls = (fetch: ReturnType<typeof createMockFetch>, suffix: string) =>
  fetch.calls.filter((call) => call.url.endsWith(suffix)).length;

describe("ChatGPTHandler", () => {
  it.effect("runs the full login → status → session → logout lifecycle", () =>
    Effect.gen(function* () {
      // 1. Start login.
      const login = yield* send(new Request(`${BASE}/login`, { method: "POST" }));
      assert.strictEqual(login.status, 200);
      assert.deepInclude(yield* readJson(login), {
        status: "pending",
        userCode: "ABCD-1234",
        verificationUrl: "https://auth.openai.com/codex/device",
      });
      const cookie = cookieFrom(login);
      assert.include(cookie, "lwc_session=");
      const setCookie = login.headers.get("set-cookie") ?? "";
      for (const attribute of ["Path=/", "Max-Age=2592000", "HttpOnly", "Secure", "SameSite=Lax"]) {
        assert.include(setCookie, attribute);
      }

      // 2. Poll status until authenticated.
      yield* TestClock.adjust("2 seconds");
      const status = yield* readJson(yield* send(new Request(`${BASE}/status`, { headers: { cookie } })));
      assert.strictEqual(status["status"], "authenticated");
      assert.deepInclude(status["user"], { email: "savio@result.dev", plan: "pro" });

      // 3. Session reflects the authenticated user without polling.
      const session = yield* readJson(yield* send(new Request(`${BASE}/session`, { headers: { cookie } })));
      assert.strictEqual(session["status"], "authenticated");
      const direct = yield* ChatGPTHandler.use((handler) =>
        handler.getSession(new Request(`${BASE}/x`, { headers: { cookie } })),
      );
      assert.deepStrictEqual(JSON.parse(JSON.stringify(direct)), session);

      // 4. Logout clears the session.
      const logout = yield* send(new Request(`${BASE}/logout`, { method: "POST", headers: { cookie } }));
      assert.strictEqual((yield* readJson(logout))["status"], "unauthenticated");
      assert.include(logout.headers.get("set-cookie"), "Max-Age=0");
      const after = yield* readJson(yield* send(new Request(`${BASE}/session`, { headers: { cookie } })));
      assert.strictEqual(after["status"], "unauthenticated");
    }).pipe(Effect.provide(handlerLayer(createOpenAIMock({ pollsUntilAuthorized: 1 })))));

  it.effect("ignores a session cookie with a forged signature", () =>
    Effect.gen(function* () {
      const cookie = yield* signIn;
      const forged = `${cookie.slice(0, -4)}AAAA`;
      const session = yield* readJson(yield* send(new Request(`${BASE}/session`, { headers: { cookie: forged } })));
      assert.strictEqual(session["status"], "unauthenticated");
    }).pipe(Effect.provide(handlerLayer(createOpenAIMock()))));

  it.effect("proxies /responses for an authenticated session and streams", () =>
    Effect.gen(function* () {
      const cookie = yield* signIn;
      const responses = yield* postResponses(cookie, { model: "gpt-5.5", input: "Tell me a joke?" });
      assert.strictEqual(responses.status, 200);
      assert.include(responses.headers.get("content-type"), "text/event-stream");
      assert.strictEqual(responses.headers.get("cache-control"), "no-store");
      assert.include(yield* Effect.promise(() => responses.text()), "response.output_text.delta");
    }).pipe(Effect.provide(handlerLayer(createOpenAIMock()))));

  it.effect("surfaces upstream /responses failures with their status", () => {
    const fetch = createOpenAIMock();
    const failing = createMockFetch((url, init) =>
      new URL(url).pathname.endsWith("/responses") ? new Response("model overloaded", { status: 503 }) : fetch(url, init),
    );
    return Effect.gen(function* () {
      const cookie = yield* signIn;
      const responses = yield* postResponses(cookie, { model: "gpt-5.5", input: "hi" });
      assert.strictEqual(responses.status, 503);
      assert.deepStrictEqual(yield* readJson(responses), {
        error: "responses_request_failed",
        status: 503,
        detail: "model overloaded",
      });
    }).pipe(Effect.provide(handlerLayer(failing)));
  });

  it.effect("stops reading an upstream error body when the client goes away", () => {
    let upstreamSignal: AbortSignal | undefined;
    let reading: () => void = () => {};
    const bodyRead = new Promise<void>((resolve) => (reading = resolve));
    const fetch = createOpenAIMock();
    const stalled = createMockFetch((url, init) => {
      if (!new URL(url).pathname.endsWith("/responses")) return fetch(url, init);
      upstreamSignal = init?.signal ?? undefined;
      // Error headers, then a body that never finishes once the handler reads it.
      const body = new ReadableStream<Uint8Array>({ pull: () => reading() }, { highWaterMark: 0 });
      return new Response(body, { status: 503 });
    });
    return Effect.gen(function* () {
      const cookie = yield* signIn;
      const caller = new AbortController();
      const pending = yield* Effect.forkChild(
        send(
          new Request(`${BASE}/responses`, {
            method: "POST",
            headers: { cookie, "content-type": "application/json" },
            body: JSON.stringify({ model: "gpt-5.5", input: "hi" }),
            signal: caller.signal,
          }),
        ),
      );
      yield* Effect.promise(() => bodyRead);
      caller.abort(new DOMException("Stopped by user", "AbortError"));
      const response = yield* Fiber.join(pending);
      assert.strictEqual(response.status, 499);
      assert.isTrue(upstreamSignal?.aborted);
    }).pipe(Effect.provide(handlerLayer(stalled)));
  });

  it.effect("aborts the upstream body when the client goes away mid-stream", () => {
    let upstreamSignal: AbortSignal | undefined;
    const fetch = createOpenAIMock();
    const streaming = createMockFetch((url, init) => {
      if (!new URL(url).pathname.endsWith("/responses")) return fetch(url, init);
      upstreamSignal = init?.signal ?? undefined;
      return new Response(new ReadableStream<Uint8Array>(), { headers: { "content-type": "text/event-stream" } });
    });
    return Effect.gen(function* () {
      const cookie = yield* signIn;
      const caller = new AbortController();
      const response = yield* send(
        new Request(`${BASE}/responses`, {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-5.5", input: "hi" }),
          signal: caller.signal,
        }),
      );
      assert.strictEqual(response.status, 200);
      caller.abort(new DOMException("Stopped by user", "AbortError"));
      const error = yield* Effect.flip(Effect.tryPromise(() => response.text()));
      assert.strictEqual((error.cause as Error).name, "AbortError");
      assert.isTrue(upstreamSignal?.aborted);
    }).pipe(Effect.provide(handlerLayer(streaming)));
  });

  it.effect("enforces the responses proxy model allowlist", () =>
    Effect.gen(function* () {
      const cookie = yield* signIn;
      const disallowed = yield* postResponses(cookie, { model: "gpt-other", input: "hi" });
      assert.strictEqual(disallowed.status, 403);
      assert.deepStrictEqual(yield* readJson(disallowed), { error: "model_not_allowed", model: "gpt-other" });
      assert.strictEqual((yield* postResponses(cookie, { model: "gpt-allowed", input: "hi" })).status, 200);
    }).pipe(Effect.provide(handlerLayer(createOpenAIMock(), { server: { allowedModels: ["gpt-allowed"] } }))));

  it.effect("enforces the responses proxy request body limit", () =>
    Effect.gen(function* () {
      const cookie = yield* signIn;
      const tooLarge = yield* postResponses(cookie, { input: "this body is too large" });
      assert.strictEqual(tooLarge.status, 413);
      assert.deepStrictEqual(yield* readJson(tooLarge), { error: "responses_request_too_large", maxRequestBytes: 20 });

      // A streamed body without a content-length stops once it passes the limit.
      const chunks = ["{\"model\":", "\"gpt-5.5\",", "\"input\":\"far too long\"}"];
      const streamed = yield* send(
        new Request(`${BASE}/responses`, {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              const chunk = chunks.shift();
              if (chunk === undefined) controller.close();
              else controller.enqueue(new TextEncoder().encode(chunk));
            },
          }),
          duplex: "half",
        } as RequestInit),
      );
      assert.strictEqual(streamed.status, 413);
    }).pipe(Effect.provide(handlerLayer(createOpenAIMock(), { server: { maxRequestBytes: 20 } }))));

  for (const [model, effort] of [
    ["gpt-6-luna", "max"],
    ["gpt-6-sol", "ultra"],
    ["gpt-6-astra", "ultra"],
  ] as const) {
    it.effect(`passes ${model} with ${effort} reasoning through the proxy`, () => {
      let responseBody: Record<string, unknown> | undefined;
      const fetch = createOpenAIMock();
      const capturing = createMockFetch(async (url, init) => {
        if (new URL(url).pathname.endsWith("/responses")) {
          responseBody = JSON.parse(await new Response(init?.body ?? null).text());
        }
        return fetch(url, init);
      });
      return Effect.gen(function* () {
        const cookie = yield* signIn;
        const responses = yield* postResponses(
          cookie,
          { model, input: "hi" },
          { "x-login-with-chatgpt-reasoning-effort": effort.toUpperCase() },
        );
        assert.strictEqual(responses.status, 200);
        assert.deepInclude(responseBody?.["reasoning"], { effort });

        const invalid = yield* postResponses(
          cookie,
          { model: "gpt-5.5", input: "hi" },
          { "x-login-with-chatgpt-reasoning-effort": "galaxy" },
        );
        assert.strictEqual(invalid.status, 400);
        assert.deepStrictEqual(yield* readJson(invalid), { error: "invalid_reasoning_effort", reasoningEffort: "galaxy" });
      }).pipe(Effect.provide(handlerLayer(capturing)));
    });
  }

  it.effect("rejects invalid /responses bodies before proxying", () => {
    const fetch = createOpenAIMock();
    return Effect.gen(function* () {
      const cookie = yield* signIn;
      const invalid = yield* postResponses(cookie, "nope");
      assert.strictEqual(invalid.status, 400);
      assert.deepStrictEqual(yield* readJson(invalid), {
        error: "invalid_responses_request",
        message: "Expected a JSON object body.",
      });
      const noModel = yield* postResponses(cookie, { input: "hi" });
      assert.deepStrictEqual(yield* readJson(noModel), {
        error: "invalid_responses_request",
        message: "`model` must be a string.",
      });
      assert.strictEqual(countCalls(fetch, "/responses"), 0);
    }).pipe(Effect.provide(handlerLayer(fetch)));
  });

  it.effect("lists models for an authenticated session", () =>
    Effect.gen(function* () {
      const cookie = yield* signIn;
      const models = yield* send(new Request(`${BASE}/models`, { headers: { cookie } }));
      assert.strictEqual(models.status, 200);
      assert.deepStrictEqual(yield* readJson(models), { models: ["gpt-a", "gpt-b"] });
      assert.deepStrictEqual(
        yield* ChatGPTHandler.use((handler) => handler.getModels(new Request(`${BASE}/models`, { headers: { cookie } }))),
        Option.some(["gpt-a", "gpt-b"]),
      );
    }).pipe(Effect.provide(handlerLayer(createOpenAIMock({ models: ["gpt-a", "gpt-b"] })))));

  it.effect("reports a failed model list with its upstream status and code", () => {
    const fetch = createOpenAIMock();
    const failing = createMockFetch((url, init) =>
      new URL(url).pathname.endsWith("/models") ? new Response("denied", { status: 403 }) : fetch(url, init),
    );
    return Effect.gen(function* () {
      const cookie = yield* signIn;
      const models = yield* send(new Request(`${BASE}/models`, { headers: { cookie } }));
      assert.strictEqual(models.status, 403);
      assert.deepStrictEqual(yield* readJson(models), {
        models: [],
        error: "models_request_failed",
        message: "Model list request failed (403).",
        status: 403,
      });
    }).pipe(Effect.provide(handlerLayer(failing)));
  });

  it.effect("rejects /responses and /models without an authenticated session", () =>
    Effect.gen(function* () {
      const responses = yield* send(
        new Request(`${BASE}/responses`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } }),
      );
      assert.strictEqual(responses.status, 401);
      assert.strictEqual((yield* send(new Request(`${BASE}/models`))).status, 401);
    }).pipe(Effect.provide(handlerLayer(createOpenAIMock()))));

  it.effect("rate limits /responses per session and recovers after the window", () =>
    Effect.gen(function* () {
      const cookie = yield* signIn;
      const request = () => postResponses(cookie, { model: "gpt-5.5", input: "hi" });
      assert.strictEqual((yield* request()).status, 200);
      assert.strictEqual((yield* request()).status, 200);
      const limited = yield* request();
      assert.strictEqual(limited.status, 429);
      assert.strictEqual(limited.headers.get("retry-after"), "60");
      assert.deepStrictEqual(yield* readJson(limited), { error: "rate_limited", retryAfterSeconds: 60 });

      yield* TestClock.adjust("61 seconds");
      assert.strictEqual((yield* request()).status, 200);
    }).pipe(Effect.provide(handlerLayer(createOpenAIMock(), { rateLimit: 2 }))));

  it.effect("atomically rate limits concurrent /responses requests", () =>
    Effect.gen(function* () {
      const cookie = yield* signIn;
      const statuses = yield* Effect.forEach(
        Array.from({ length: 6 }),
        () => Effect.map(postResponses(cookie, { model: "gpt-5.5", input: "hi" }), (response) => response.status),
        { concurrency: "unbounded" },
      );
      assert.strictEqual(statuses.filter((status) => status === 200).length, 2);
      assert.strictEqual(statuses.filter((status) => status === 429).length, 4);
    }).pipe(Effect.provide(handlerLayer(createOpenAIMock(), { rateLimit: 2 }))));

  it.effect("rejects cross-origin POSTs unless the origin is allowlisted", () =>
    Effect.gen(function* () {
      const login = (url: string, headers: Record<string, string> = {}) =>
        Effect.map(send(new Request(url, { method: "POST", headers })), (response) => response.status);

      // Same-origin browser POST passes.
      assert.strictEqual(yield* login(`${BASE}/login`, { origin: "https://app.dev" }), 200);
      // Matching host with a different scheme is still cross-origin.
      assert.strictEqual(yield* login(`${BASE}/login`, { origin: "http://app.dev" }), 403);
      // TLS-terminating proxies may expose an internal http URL but forward the public scheme.
      assert.strictEqual(
        yield* login("http://app.dev/api/chatgpt/login", { origin: "https://app.dev", "x-forwarded-proto": "https" }),
        200,
      );
      // Allowlisted cross-origin POST passes.
      assert.strictEqual(yield* login(`${BASE}/login`, { origin: "https://trusted.example" }), 200);

      // Anything else is rejected before reaching the route.
      const crossSite = yield* send(
        new Request(`${BASE}/login`, { method: "POST", headers: { origin: "https://evil.example" } }),
      );
      assert.strictEqual(crossSite.status, 403);
      assert.strictEqual((yield* readJson(crossSite))["error"], "origin_not_allowed");
      assert.strictEqual(yield* login(`${BASE}/logout`, { origin: "null" }), 403);

      // Non-browser requests (no Origin header) are unaffected.
      assert.strictEqual(yield* login(`${BASE}/login`), 200);
    }).pipe(
      Effect.provide(handlerLayer(createOpenAIMock(), { server: { allowedOrigins: ["https://trusted.example"] } })),
    ));

  it.effect("deduplicates concurrent token refreshes for one session", () => {
    const fetch = createMockFetch((url) => {
      if (url.endsWith("/deviceauth/usercode")) {
        return jsonResponse({ device_auth_id: "dev_1", user_code: "ABCD-1234", interval: "1" });
      }
      if (url.endsWith("/deviceauth/token")) {
        return jsonResponse({ authorization_code: "ac", code_challenge: "c", code_verifier: "v" });
      }
      if (url.endsWith("/oauth/token")) {
        // exp: 2s epoch. Already expired against the test clock, so every
        // freshTokens call would refresh without single-flight dedup.
        return jsonResponse({ access_token: makeJwt({ exp: 2 }), refresh_token: "rt", id_token: makeIdToken() });
      }
      if (new URL(url).pathname.endsWith("/models")) return jsonResponse({ models: [] });
      return Promise.reject(new Error(`unexpected request: ${url}`));
    });
    return Effect.gen(function* () {
      const cookie = yield* signIn;
      const before = countCalls(fetch, "/oauth/token");
      const getModels = ChatGPTHandler.use((handler) =>
        handler.getModels(new Request(`${BASE}/session`, { headers: { cookie } })),
      );
      yield* Effect.all([getModels, getModels, getModels, getModels], { concurrency: "unbounded" });
      assert.strictEqual(countCalls(fetch, "/oauth/token") - before, 1);
    }).pipe(Effect.provide(handlerLayer(fetch)));
  });

  it.effect("refreshes an expiring session on /status and keeps it signed in", () => {
    const fetch = createOpenAIMock();
    return Effect.gen(function* () {
      const cookie = yield* signIn;
      yield* TestClock.adjust("59 minutes");
      const status = yield* readJson(yield* send(new Request(`${BASE}/status`, { headers: { cookie } })));
      assert.strictEqual(status["status"], "authenticated");
      // One exchange at sign-in, one refresh once the token neared expiry.
      assert.strictEqual(countCalls(fetch, "/oauth/token"), 2);
    }).pipe(Effect.provide(handlerLayer(fetch)));
  });

  it.effect("returns 404 for unknown routes and 405 for wrong methods", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* send(new Request(`${BASE}/nope`))).status, 404);
      const wrongMethod = yield* send(new Request(`${BASE}/login`));
      assert.strictEqual(wrongMethod.status, 405);
      assert.strictEqual(wrongMethod.headers.get("allow"), "POST");
    }).pipe(Effect.provide(handlerLayer(createOpenAIMock()))));
});

