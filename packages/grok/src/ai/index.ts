import { createXai } from "@ai-sdk/xai";
import { Option, Redacted, Schema } from "effect";

import { GROK_USER_AGENT } from "../core/oauth";

const GROK_OAUTH_DUMMY_API_KEY = "xai-oauth-managed-by-autopr";

type GrokOAuthProviderOptions = {
  accessToken: () => GrokAccessToken | Promise<GrokAccessToken>;
  promptCacheKey?: string;
  fetch?: typeof fetch;
};

type GrokAccessToken = string | Redacted.Redacted<string>;

export function createGrokOAuthProvider(options: GrokOAuthProviderOptions) {
  return createXai({
    apiKey: GROK_OAUTH_DUMMY_API_KEY,
    fetch: createGrokOAuthFetch(options),
  });
}

function createGrokOAuthFetch(options: GrokOAuthProviderOptions) {
  const requestFetch = options.fetch ?? fetch;
  return async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const token = await options.accessToken();
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${Redacted.isRedacted(token) ? Redacted.value(token) : token}`);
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

const JsonObjectBody = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

function withPromptCacheKey(url: string, body: RequestInit["body"], promptCacheKey: string | undefined) {
  const key = promptCacheKey?.trim();
  if (!key || !/\/responses(?:\?|$)/.test(url) || typeof body !== "string") {
    return body;
  }

  return Schema.decodeUnknownOption(JsonObjectBody)(body).pipe(Option.match({
    onNone: () => body,
    onSome: (parsed) => JSON.stringify({ ...parsed, prompt_cache_key: key }),
  }));
}

export type GrokResponsesModel = ReturnType<ReturnType<typeof createGrokOAuthProvider>["responses"]>;
