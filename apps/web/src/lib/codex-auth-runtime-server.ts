import { createChatGPTProxyProvider } from "@autopr/chatgpt/ai";
import {
  BASE_PATH,
  ChatGPTHandler,
  ChatGPTStoreError,
  layerChatGPTConfig,
  layerServerConfigFromEnv,
  makeProxyFetch,
  RateLimitBucket,
  RateLimiter,
  REASONING_EFFORT_HEADER,
  SessionCipher,
  SessionStore,
  type Store,
  StoredSession,
} from "@autopr/chatgpt/server";
import { Config, Effect, Layer, Option, Schema } from "effect";

import type { AgentGrantContext } from "#/lib/trigger-agent-contract";
import { optionalEnv, WorkOSClient } from "#/lib/workos-client";
import { AgentGrantContextFields, agentGrants, cachedUntilFailure, vaultStore } from "#/lib/workos-vault-store";

export type CodexResponsesModel = ReturnType<ReturnType<typeof createChatGPTProxyProvider>["responses"]>;

/** Codex is not connected, not usable for the request, or not configured. `status` is what API routes answer. */
export class CodexConnectionError extends Schema.TaggedError<CodexConnectionError>()("CodexConnectionError", {
  message: Schema.String,
  status: Schema.Number,
}) {}

/** A ChatGPT package store over WorkOS Vault. */
const chatGPTVaultStore = <S extends Schema.Codec<unknown, unknown>>(scope: string, schema: S) =>
  Effect.map(Effect.context<WorkOSClient>(), (context): Store<S["Type"]> => {
    const store = vaultStore(scope, schema);
    const call = <A, E>(operation: ChatGPTStoreError["operation"], effect: Effect.Effect<A, E, WorkOSClient>) =>
      effect.pipe(
        Effect.mapError((cause) => new ChatGPTStoreError({ operation, cause })),
        Effect.provideContext(context),
      );
    return {
      get: (key) => call("get", store.get(key)),
      set: (key, value, ttl) => call("set", store.set(key, value, ttl)),
      delete: (key) => call("delete", store.delete(key)),
      update: (key, f) => call("update", store.update(key, (current) => Effect.succeed(f(current)))),
    };
  });

/** Session cookies are signed and tokens encrypted with `LWC_SECRET`; production refuses to run without one. */
const CipherLayer = Layer.unwrap(Effect.gen(function* () {
  const secret = yield* Config.option(
    Config.Redacted("LWC_SECRET").pipe(Config.orElse(() => Config.Redacted("LOGIN_WITH_CHATGPT_SECRET"))),
  );
  const environment = yield* optionalEnv("NODE_ENV");
  if (Option.isNone(secret) && Option.contains(environment, "production")) {
    return yield* new CodexConnectionError({ message: "Login with ChatGPT is not configured. Set LWC_SECRET.", status: 500 });
  }
  return Option.match(secret, { onNone: () => SessionCipher.layerEphemeral, onSome: SessionCipher.layer });
}));

/**
 * The `/api/chatgpt/*` backend: sessions and the `/responses` rate limit in
 * WorkOS Vault, origin and model policy from `LWC_*` settings. Requires
 * `WorkOSClient` and an `HttpClient`.
 */
export const ChatGPTLayer = ChatGPTHandler.layer.pipe(
  Layer.provide([
    Layer.effect(SessionStore, chatGPTVaultStore("session", StoredSession)),
    Layer.unwrap(Effect.map(chatGPTVaultStore("responses-rate", RateLimitBucket), RateLimiter.layerConfig)),
    CipherLayer,
  ]),
  Layer.provide([
    layerServerConfigFromEnv,
    Layer.unwrap(Effect.map(optionalEnv("LWC_CLIENT_VERSION"), (version) =>
      layerChatGPTConfig({ clientVersion: Option.getOrUndefined(Option.map(version, (value) => value.trim())) }))),
  ]),
);

export const codexAgentGrants = agentGrants(
  "agent-codex-grant",
  Schema.Struct({ ...AgentGrantContextFields, sessionCookieHeader: Schema.String }),
  { label: "Codex", rejected: (message) => new CodexConnectionError({ message, status: 401 }) },
);

/** A request carrying only `cookieHeader`, which selects the ChatGPT session. */
function authRequestFromCookieHeader(cookieHeader: string) {
  return new Request(`http://autopr.local${BASE_PATH}/session`, { headers: { cookie: cookieHeader } });
}

export type CodexResponsesModelCredentials =
  | { chatgptCookieHeader: string; credentialsGrantId?: never }
  | { credentialsGrantId: string; credentialsGrantContext: AgentGrantContext; chatgptCookieHeader?: never };

/**
 * A model whose requests run through the ChatGPT handler as the credential's
 * session. A grant is redeemed on the first request, once; a failed redemption
 * is retried by the next request.
 */
export const createCodexResponsesModel = Effect.fn("createCodexResponsesModel")(function* (
  options: { modelId: string; reasoningEffort: string } & CodexResponsesModelCredentials,
) {
  const handler = yield* ChatGPTHandler;
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const sessionCookieHeader = yield* cachedUntilFailure(
    typeof options.chatgptCookieHeader === "string"
      ? Effect.succeed(options.chatgptCookieHeader)
      : Effect.map(codexAgentGrants.take(options.credentialsGrantId, options.credentialsGrantContext), (grant) => grant.sessionCookieHeader),
  );
  const handle = (request: Request) => run(handler.handle(request));

  return createChatGPTProxyProvider({
    basePath: BASE_PATH,
    // The AI SDK calls this outside Effect; each call runs the handler with the session's cookie.
    fetch: (async (input, init) =>
      makeProxyFetch(authRequestFromCookieHeader(await run(sessionCookieHeader)), handle)(input, init)) as typeof fetch,
    headers: { [REASONING_EFFORT_HEADER]: options.reasoningEffort },
  }).responses(options.modelId);
});
