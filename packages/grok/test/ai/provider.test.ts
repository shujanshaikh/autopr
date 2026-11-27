import { Redacted } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";

import { createGrokOAuthProvider } from "../../src/ai/index";

function generate(options: { promptCacheKey?: string; accessToken?: () => Promise<string | Redacted.Redacted<string>> } = {}) {
  const requestFetch = vi.fn(async (_input: string, _init?: { headers?: ConstructorParameters<typeof Headers>[0]; body?: string }) =>
    Response.json({ error: "stop" }, { status: 500 }));
  const model = createGrokOAuthProvider({
    accessToken: async () => "subscription-token",
    fetch: requestFetch as unknown as typeof fetch,
    ...options,
  }).responses("grok-4.5");
  return {
    requestFetch,
    run: () => Promise.resolve(model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    })).catch(() => undefined),
  };
}

describe("Grok OAuth provider", () => {
  it("creates an xAI Responses model", () => {
    const model = createGrokOAuthProvider({ accessToken: () => "access" }).responses("grok-4");
    expect(model.provider).toBe("xai.responses");
    expect(model.modelId).toBe("grok-4");
  });

  it("replaces the SDK placeholder key with the subscription bearer", async () => {
    const { requestFetch, run } = generate();
    await run();

    const headers = new Headers(requestFetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer subscription-token");
  });

  it("unwraps a redacted subscription bearer", async () => {
    const { requestFetch, run } = generate({ accessToken: async () => Redacted.make("redacted-token") });
    await run();

    const headers = new Headers(requestFetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer redacted-token");
  });

  it("injects the stable conversation cache key into Responses requests", async () => {
    const { requestFetch, run } = generate({ promptCacheKey: "thread-123" });
    await run();

    expect(requestFetch.mock.calls[0]?.[0]).toMatch(/\/responses$/);
    expect(JSON.parse(requestFetch.mock.calls[0]?.[1]?.body ?? "")).toMatchObject({
      model: "grok-4.5",
      prompt_cache_key: "thread-123",
    });
  });
});
