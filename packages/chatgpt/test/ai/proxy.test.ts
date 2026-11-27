import { describe, expect, test } from "vite-plus/test";
import { createChatGPTProxyProvider } from "../../src/ai/proxy.ts";
import { createMockFetch, jsonResponse } from "../core/helpers.ts";

describe("createChatGPTProxyProvider", () => {
  test("sends Responses requests to the mounted handler with the extra headers", async () => {
    const fetch = createMockFetch(() => jsonResponse({ error: "stop" }, 500));
    const model = createChatGPTProxyProvider({
      basePath: "http://autopr.local/api/chatgpt/",
      fetch,
      headers: { "x-login-with-chatgpt-reasoning-effort": "high" },
    }).responses("gpt-test");

    await expect(model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    })).rejects.toThrow();

    const call = fetch.calls[0];
    expect(call?.url).toBe("http://autopr.local/api/chatgpt/responses");
    expect(new Headers(call?.init?.headers).get("x-login-with-chatgpt-reasoning-effort")).toBe("high");
    expect(JSON.parse(call?.init?.body as string)).toMatchObject({ model: "gpt-test" });
  });
});
