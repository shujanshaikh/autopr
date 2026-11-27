import { createXai } from "@ai-sdk/xai";

import { GROK_USER_AGENT } from "../core/index";

/** Placeholder for the SDK; the OAuth fetch replaces it with the subscription bearer. */
const GROK_OAUTH_DUMMY_API_KEY = "xai-oauth-managed-by-autopr";

/** Creates an xAI provider authenticated with a SuperGrok subscription access token. */
export function createGrokOAuthProvider(options: {
  accessToken: () => string | Promise<string>;
  /** Injected as `prompt_cache_key` into every Responses request. */
  promptCacheKey?: string;
  fetch?: typeof fetch;
}) {
  return createXai({
    apiKey: GROK_OAUTH_DUMMY_API_KEY,
    fetch: createGrokOAuthFetch(options),
  });
}

/** The AI SDK calls fetch with a URL and a JSON string body. */
function createGrokOAuthFetch(options: {
  accessToken: () => string | Promise<string>;
  promptCacheKey?: string;
  fetch?: typeof fetch;
}) {
  const requestFetch = options.fetch ?? fetch;
  return async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${await options.accessToken()}`);
    headers.set("User-Agent", GROK_USER_AGENT);
    return requestFetch(input, {
      ...init,
      headers,
      body: withPromptCacheKey(requestUrl(input), init?.body, options.promptCacheKey),
    });
  };
}

function requestUrl(input: Parameters<typeof fetch>[0]) {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

function withPromptCacheKey(url: string, body: RequestInit["body"], promptCacheKey: string | undefined) {
  const key = promptCacheKey?.trim();
  if (!key || !/\/responses(?:\?|$)/.test(url) || typeof body !== "string") {
    return body;
  }

  try {
    const parsed = JSON.parse(body) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return body;
    return JSON.stringify({ ...parsed, prompt_cache_key: key });
  } catch {
    return body;
  }
}

export type GrokResponsesModel = ReturnType<ReturnType<typeof createGrokOAuthProvider>["responses"]>;
