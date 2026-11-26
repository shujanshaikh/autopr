import { createOpenAI } from "@ai-sdk/openai";
import type { FetchLike } from "../core/types.ts";

/**
 * Creates an AI SDK OpenAI provider that sends `/responses` to the mounted
 * ChatGPT handler instead of holding tokens. Pass the handler's request-scoped
 * `proxyFetch(request)` as `fetch` so the session cookie selects the user.
 */
export function createChatGPTProxyProvider(options: {
  basePath: string;
  fetch: FetchLike;
  headers?: Record<string, string>;
}) {
  return createOpenAI({
    baseURL: options.basePath.replace(/\/+$/, ""),
    // Ignored: the proxy authenticates with the session cookie.
    apiKey: "login-with-chatgpt-proxy",
    fetch: options.fetch,
    headers: options.headers,
  });
}
