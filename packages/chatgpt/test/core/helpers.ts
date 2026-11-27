import { Effect, Layer } from "effect";
import { Base64Url } from "effect/encoding";
import { FetchHttpClient, type HttpClient } from "effect/http";

const encoder = new TextEncoder();

/** Builds an unsigned JWT (`alg: none`) with the given claims. */
export function makeJwt(payload: Record<string, unknown>): string {
  const header = Base64Url.encode(encoder.encode(JSON.stringify({ alg: "none", typ: "JWT" })));
  const body = Base64Url.encode(encoder.encode(JSON.stringify(payload)));
  return `${header}.${body}.sig`;
}

/**
 * Builds an id token carrying the ChatGPT account/plan claims. Expiry is in
 * seconds from `nowMs`, which defaults to `TestClock`'s epoch 0.
 */
export function makeIdToken(
  options: {
    accountId?: string;
    email?: string;
    name?: string;
    plan?: string;
    expiresInSeconds?: number;
    nowMs?: number;
  } = {},
): string {
  return makeJwt({
    email: options.email,
    name: options.name,
    exp: Math.floor((options.nowMs ?? 0) / 1000) + (options.expiresInSeconds ?? 3600),
    "https://api.openai.com/auth": {
      chatgpt_account_id: options.accountId ?? "acct_123",
      chatgpt_plan_type: options.plan,
    },
  });
}

/** Builds an access token expiring `expiresInSeconds` after `nowMs` (default `TestClock`'s epoch 0). */
export function makeAccessToken(expiresInSeconds: number, nowMs = 0): string {
  return makeJwt({ exp: Math.floor(nowMs / 1000) + expiresInSeconds });
}

/** Convenience JSON `Response`. */
export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export interface MockFetchCall {
  url: string;
  init?: RequestInit;
}

/** A recording mock fetch driven by a handler function. */
export function createMockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): typeof fetch & { calls: MockFetchCall[] } {
  const calls: MockFetchCall[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch & { calls: MockFetchCall[] };
  fn.calls = calls;
  return fn;
}

/** The real `FetchHttpClient`, sending through `fetch`. */
export const httpClientLayer = (fetch: typeof globalThis.fetch): Layer.Layer<HttpClient.HttpClient> =>
  FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)));

/** A recorded request's headers. */
export const headersOf = (call: MockFetchCall | undefined) => new Headers(call?.init?.headers);

/** A recorded request's body as text. */
export const bodyOf = (call: MockFetchCall | undefined) =>
  Effect.promise(() => new Response(call?.init?.body ?? null).text());
