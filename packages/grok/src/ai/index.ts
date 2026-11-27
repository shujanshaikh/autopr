import { createXai } from "@ai-sdk/xai";
import { Option, Redacted, Schema } from "effect";

import { GROK_USER_AGENT } from "../core/oauth";

/** Placeholder for the SDK; the OAuth fetch replaces it with the subscription bearer. */
const GROK_OAUTH_DUMMY_API_KEY = "xai-oauth-managed-by-autopr";

type GrokOAuthProviderOptions = {
  /** Read before every request, so callers can refresh the subscription token in between. */
  accessToken: () => GrokAccessToken | Promise<GrokAccessToken>;
  /** Injected as `prompt_cache_key` into every Responses request. */
  promptCacheKey?: string;
  fetch?: typeof fetch;
};

type GrokAccessToken = string | Redacted.Redacted<string>;

/** Creates an xAI provider authenticated with a SuperGrok subscription access token. */
export function createGrokOAuthProvider(options: GrokOAuthProviderOptions) {
  return createXai({
    apiKey: GROK_OAUTH_DUMMY_API_KEY,
    fetch: createGrokOAuthFetch(options),
  });
}

/** The AI SDK calls fetch with a URL and a JSON string body. */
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

/** A JSON object request body; any other body is passed through untouched. */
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
