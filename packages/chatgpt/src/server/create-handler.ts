import { Effect, Layer, ManagedRuntime, Option, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { type ChatGPTConfigOptions, layerChatGPTConfig } from "../core/config.ts";
import { type KeyValueStore, storeFromKeyValueStore } from "../core/store.ts";
import { SessionCipher } from "./cipher.ts";
import { BASE_PATH, ChatGPTHandler, type PublicSession, layerServerConfig, resolveServerConfig } from "./handler.ts";
import { makeProxyFetch } from "./proxy-fetch.ts";
import { RateLimitBucket, RateLimiter } from "./rate-limit.ts";
import { SessionStore, type StoredSession } from "./sessions.ts";

export interface CreateChatGPTHandlerOptions extends Omit<ChatGPTConfigOptions, "requestTimeout"> {
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
  /**
   * Signs session cookies and encrypts tokens at rest. Without one an
   * ephemeral secret is generated and sessions do not survive a restart.
   */
  secret?: string;
  sessionStore: KeyValueStore<StoredSession>;
  responsesProxy?: {
    allowedModels?: readonly string[];
    maxRequestBytes?: number;
    /** Per-session fixed-window limit for `/responses`. Off when omitted. */
    rateLimit?: { limit?: number; store: KeyValueStore<RateLimitBucket> };
  };
  allowedOrigins?: readonly string[];
}

/** @deprecated The Promise surface of {@link createChatGPTHandler}. */
export interface LegacyChatGPTHandler {
  basePath: string;
  handler: (request: Request) => Promise<Response>;
  proxyFetch: (request: Request) => typeof fetch;
  getSession: (request: Request) => Promise<PublicSession>;
  getModels: (request: Request) => Promise<string[] | undefined>;
}

/**
 * Promise adapter over {@link ChatGPTHandler} with its own runtime.
 *
 * @deprecated Provide `ChatGPTHandler.layer` (with `SessionStore`,
 * `SessionCipher`, `RateLimiter`, and an `HttpClient`) to the app runtime and
 * run `handleChatGPTRequest`; use `makeProxyFetch` for AI SDK providers.
 */
export function createChatGPTHandler(options: CreateChatGPTHandlerOptions): LegacyChatGPTHandler {
  const proxy = options.responsesProxy ?? {};
  const server = { allowedOrigins: options.allowedOrigins, allowedModels: proxy.allowedModels, maxRequestBytes: proxy.maxRequestBytes };
  // Invalid origins throw here, at creation, as they always have.
  resolveServerConfig(server);

  const layer = ChatGPTHandler.layer.pipe(
    Layer.provide([
      SessionStore.layerKeyValue(options.sessionStore),
      proxy.rateLimit
        ? RateLimiter.layerFixedWindow({
            limit: proxy.rateLimit.limit,
            store: storeFromKeyValueStore(RateLimitBucket, proxy.rateLimit.store),
          })
        : RateLimiter.layerDisabled,
      options.secret ? SessionCipher.layer(Redacted.make(options.secret)) : SessionCipher.layerEphemeral,
      FetchHttpClient.layer,
    ]),
    Layer.provide([
      layerChatGPTConfig({ ...options, requestTimeout: options.requestTimeoutMs }),
      layerServerConfig(server),
      options.fetch ? Layer.succeed(FetchHttpClient.Fetch, options.fetch) : Layer.empty,
    ]),
  );
  const runtime = ManagedRuntime.make(layer);
  const run = <A, E>(f: (handler: ChatGPTHandler["Service"]) => Effect.Effect<A, E>) =>
    runtime.runPromise(ChatGPTHandler.use(f));

  const handler = (request: Request) => run((h) => h.handle(request));
  return {
    basePath: BASE_PATH,
    handler,
    proxyFetch: (request) => makeProxyFetch(request, handler),
    getSession: (request) => run((h) => h.getSession(request)),
    getModels: (request) =>
      run((h) => Effect.map(h.getModels(request), (models) => Option.map(models, (list) => [...list]).pipe(Option.getOrUndefined))),
  };
}
