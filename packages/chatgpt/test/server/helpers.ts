import { Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { makeMemoryStore } from "../../src/core/store.ts";
import { SessionCipher } from "../../src/server/cipher.ts";
import {
  ChatGPTHandler,
  type ChatGPTServerOptions,
  handleChatGPTRequest,
  layerServerConfig,
} from "../../src/server/handler.ts";
import { type RateLimitBucket, RateLimiter } from "../../src/server/rate-limit.ts";
import { SessionStore } from "../../src/server/sessions.ts";
import {
  createMockFetch,
  httpClientLayer,
  jsonResponse,
  makeAccessToken,
  makeIdToken,
  makeJwt,
} from "../core/helpers.ts";

export { createMockFetch, jsonResponse, makeAccessToken, makeIdToken, makeJwt };

export const BASE = "https://app.dev/api/chatgpt";

/**
 * A mock of OpenAI's auth + Codex endpoints that walks the full device flow:
 * usercode → N pending polls → authorized → token exchange → responses stream.
 * Access tokens expire an hour after `nowMs` (default `TestClock`'s epoch 0).
 */
export function createOpenAIMock(
  options: { pollsUntilAuthorized?: number; account?: string; models?: string[]; nowMs?: number } = {},
) {
  const target = options.pollsUntilAuthorized ?? 1;
  let polls = 0;
  return createMockFetch((url) => {
    if (url.endsWith("/deviceauth/usercode")) {
      return jsonResponse({ device_auth_id: "dev_1", user_code: "ABCD-1234", interval: "1" });
    }
    if (url.endsWith("/deviceauth/token")) {
      polls += 1;
      if (polls < target) return new Response("", { status: 403 });
      return jsonResponse({ authorization_code: "ac", code_challenge: "c", code_verifier: "v" });
    }
    if (url.endsWith("/oauth/token")) {
      return jsonResponse({
        access_token: makeAccessToken(3600, options.nowMs),
        refresh_token: "rt",
        id_token: makeIdToken({ accountId: options.account ?? "acct_1", email: "savio@result.dev", plan: "pro" }),
      });
    }
    if (new URL(url).pathname.endsWith("/models")) {
      return jsonResponse({ models: (options.models ?? ["gpt-a", "gpt-b"]).map((slug) => ({ slug })) });
    }
    if (new URL(url).pathname.endsWith("/responses")) {
      return new Response('data: {"type":"response.output_text.delta","delta":"hi"}\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return Promise.reject(new Error(`unexpected request: ${url}`));
  });
}

export const testCipherLayer = SessionCipher.layer(Redacted.make("test-secret"));

/** A fixed-window limiter counting in memory. */
export const memoryRateLimiter = (limit: number) =>
  Layer.unwrap(
    Effect.map(makeMemoryStore<RateLimitBucket>(), (store) => RateLimiter.layerFixedWindow({ limit, store })),
  );

/** The handler over in-memory sessions, a fixed secret, and `fetch` as OpenAI. */
export const handlerLayer = (
  fetch: typeof globalThis.fetch,
  options: { server?: ChatGPTServerOptions; rateLimit?: number } = {},
) =>
  ChatGPTHandler.layer.pipe(
    Layer.provide([
      SessionStore.layerMemory,
      options.rateLimit === undefined ? RateLimiter.layerDisabled : memoryRateLimiter(options.rateLimit),
      testCipherLayer,
      httpClientLayer(fetch),
    ]),
    Layer.provide(layerServerConfig(options.server ?? {})),
  );

export const send = handleChatGPTRequest;

export const readJson = (response: Response) =>
  Effect.promise(() => response.json() as Promise<Record<string, unknown>>);

/** Extracts the session cookie name=value pair from a response for reuse. */
export const cookieFrom = (response: Response) => (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

/** Starts a login, lets the poll interval pass, and completes it; returns the session cookie. */
export const signIn = Effect.gen(function* () {
  const login = yield* send(new Request(`${BASE}/login`, { method: "POST" }));
  const cookie = cookieFrom(login);
  yield* TestClock.adjust("2 seconds");
  yield* send(new Request(`${BASE}/status`, { headers: { cookie } }));
  return cookie;
});

export const postResponses = (cookie: string, body: unknown, headers: Record<string, string> = {}) =>
  send(
    new Request(`${BASE}/responses`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
