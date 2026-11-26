import type { KeyValueStore, KeyValueStoreUpdate } from "../../src/core/store.ts";
import { createChatGPTHandler, type CreateChatGPTHandlerOptions } from "../../src/server/handler.ts";
import type { StoredSession } from "../../src/server/session.ts";
import {
  createMockFetch,
  jsonResponse,
  makeAccessToken,
  makeIdToken,
  makeJwt,
} from "../core/helpers.ts";

export { createMockFetch, jsonResponse, makeAccessToken, makeIdToken, makeJwt };

/**
 * A mock of OpenAI's auth + Codex endpoints that walks the full device flow:
 * usercode → N pending polls → authorized → token exchange → responses stream.
 */
export function createOpenAIMock(
  options: { pollsUntilAuthorized?: number; account?: string; models?: string[] } = {},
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
        access_token: makeAccessToken(3600),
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
    throw new Error(`unexpected request: ${url}`);
  });
}

/** Process-local {@link KeyValueStore} with TTL, for tests. */
export class MemoryStore<T> implements KeyValueStore<T> {
  private readonly map = new Map<string, { value: T; expiresAt?: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  get(key: string): T | undefined {
    const entry = this.map.get(key);
    if (!entry || (entry.expiresAt !== undefined && entry.expiresAt <= this.now())) return undefined;
    return entry.value;
  }

  set(key: string, value: T, options: { ttlMs?: number } = {}): void {
    this.map.set(key, { value, expiresAt: options.ttlMs === undefined ? undefined : this.now() + options.ttlMs });
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  update(key: string, updater: (current: T | undefined) => KeyValueStoreUpdate<T>): T {
    const next = updater(this.get(key));
    this.set(key, next.value, { ttlMs: next.ttlMs });
    return next.value;
  }
}

export function createTestHandler(options: Omit<CreateChatGPTHandlerOptions, "sessionStore">) {
  return createChatGPTHandler({ ...options, sessionStore: new MemoryStore<StoredSession>(options.now) });
}
