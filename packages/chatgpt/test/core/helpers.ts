import { Effect, Layer } from "effect";
import { Base64Url } from "effect/encoding";
import { FetchHttpClient, type HttpClient } from "effect/http";

const encoder = new TextEncoder();

export function makeJwt(payload: Record<string, unknown>): string {
  const header = Base64Url.encode(encoder.encode(JSON.stringify({ alg: "none", typ: "JWT" })));
  const body = Base64Url.encode(encoder.encode(JSON.stringify(payload)));
  return `${header}.${body}.sig`;
}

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

export function makeAccessToken(expiresInSeconds: number, nowMs = 0): string {
  return makeJwt({ exp: Math.floor(nowMs / 1000) + expiresInSeconds });
}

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

export const httpClientLayer = (fetch: typeof globalThis.fetch): Layer.Layer<HttpClient.HttpClient> =>
  FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)));

export const headersOf = (call: MockFetchCall | undefined) => new Headers(call?.init?.headers);

export const bodyOf = (call: MockFetchCall | undefined) =>
  Effect.promise(() => new Response(call?.init?.body ?? null).text());
