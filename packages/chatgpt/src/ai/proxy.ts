import { createOpenAI } from "@ai-sdk/openai";

export function createChatGPTProxyProvider(options: {
  basePath: string;
  fetch: typeof fetch;
  headers?: Record<string, string>;
}) {
  return createOpenAI({
    baseURL: options.basePath.replace(/\/+$/, ""),
    apiKey: "login-with-chatgpt-proxy",
    fetch: options.fetch,
    headers: options.headers,
  });
}
