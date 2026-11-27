import { assert, describe, it } from "@effect/vitest";
import type { KeyValueStore, KeyValueStoreUpdate } from "../../src/core/store.ts";
import { createChatGPTHandler } from "../../src/server/create-handler.ts";
import type { RateLimitBucket } from "../../src/server/rate-limit.ts";
import type { StoredSession } from "../../src/server/sessions.ts";
import { BASE, cookieFrom, createOpenAIMock } from "./helpers.ts";

/** A Promise-based store like the web app's WorkOS Vault store (no TTL). */
class MapStore<T> implements KeyValueStore<T> {
  readonly map = new Map<string, T>();
  async get(key: string) {
    return this.map.get(key);
  }
  async set(key: string, value: T) {
    this.map.set(key, value);
  }
  async delete(key: string) {
    this.map.delete(key);
  }
  async update(key: string, updater: (current: T | undefined) => KeyValueStoreUpdate<T>) {
    const next = updater(this.map.get(key));
    this.map.set(key, next.value);
    return next.value;
  }
}

describe("createChatGPTHandler (deprecated adapter)", () => {
  it("serves the login flow, sessions, models, and proxyFetch as Promises", async () => {
    // Real clock: tokens must expire after now.
    const fetch = createOpenAIMock({ models: ["gpt-adapter"], nowMs: Date.now() });
    const sessions = new MapStore<StoredSession>();
    const chatGPT = createChatGPTHandler({
      fetch,
      secret: "adapter-secret",
      sessionStore: sessions,
      responsesProxy: { rateLimit: { limit: 1, store: new MapStore<RateLimitBucket>() } },
    });
    assert.strictEqual(chatGPT.basePath, "/api/chatgpt");

    const login = await chatGPT.handler(new Request(`${BASE}/login`, { method: "POST" }));
    const cookie = cookieFrom(login);
    const status = await chatGPT.handler(new Request(`${BASE}/status`, { headers: { cookie } }));
    assert.strictEqual(((await status.json()) as { status: string }).status, "authenticated");
    assert.notInclude(JSON.stringify([...sessions.map.values()]), "\"rt\"");

    const request = new Request(`${BASE}/custom-ai-route`, { headers: { cookie } });
    assert.strictEqual((await chatGPT.getSession(request)).status, "authenticated");
    assert.deepStrictEqual(await chatGPT.getModels(request), ["gpt-adapter"]);

    const proxyFetch = chatGPT.proxyFetch(request);
    const models = await proxyFetch("/api/chatgpt/models", { headers: { accept: "application/json" } });
    assert.deepStrictEqual(await models.json(), { models: ["gpt-adapter"] });

    const send = () => proxyFetch("/api/chatgpt/responses", { method: "POST", body: JSON.stringify({ model: "m" }) });
    assert.strictEqual((await send()).status, 200);
    assert.strictEqual((await send()).status, 429);

    const logout = await chatGPT.handler(new Request(`${BASE}/logout`, { method: "POST", headers: { cookie } }));
    assert.include(logout.headers.get("set-cookie"), "Max-Age=0");
    assert.isUndefined(await chatGPT.getModels(request));
  });

  it("rejects when an unanswered auth failure reaches the route", async () => {
    const chatGPT = createChatGPTHandler({
      fetch: async () => new Response("", { status: 500 }),
      sessionStore: new MapStore<StoredSession>(),
    });
    let rejected: unknown;
    await chatGPT.handler(new Request(`${BASE}/login`, { method: "POST" })).catch((error: unknown) => {
      rejected = error;
    });
    assert.include(rejected, { _tag: "ChatGPTAuthError", message: "Device code request failed (500)." });
  });

  it("throws on an invalid allowed origin at creation", () => {
    assert.throws(
      () => createChatGPTHandler({ sessionStore: new MapStore<StoredSession>(), allowedOrigins: ["not a url"] }),
      TypeError,
    );
  });

});
