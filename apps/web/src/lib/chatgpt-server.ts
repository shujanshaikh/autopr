import "@tanstack/react-start/server-only";

import { createHash, randomBytes } from "node:crypto";

import type { ProviderModels } from "@autopr/backend/convex/lib/agentModels";
import { isReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import { ChatGPTAuthError, createCodexFetch, DEFAULT_CLIENT_ID, refreshTokens, resolveConfig } from "@opencoredev/loginwithchatgpt-core";
import { APICallError, type LanguageModelMiddleware } from "ai";
import { Clock, Effect, Option, Schedule, Schema } from "effect";
import { createRemoteJWKSet, jwtVerify } from "jose";

import { CHATGPT_LIMIT_MESSAGE } from "#/lib/chatgpt-usage";
import { readHarnessKeys, updateChatGPT, type ChatGPTSession } from "#/lib/harness-keys-server";
import type { WorkOSAuth } from "#/lib/workos-session";
import { vaultStore } from "#/lib/workos-vault-store";

const issuer = "https://auth.openai.com";
export const CHATGPT_RESOURCE = "https://api.openai.com/v1";
const planScope = "chatgpt.tokens.use.direct";
const random = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("base64url");

const attempts = vaultStore("chatgpt-sign-in", Schema.Struct({
  clientId: Schema.String,
  redirectUri: Schema.String,
  previous: Schema.optionalKey(Schema.String),
  state: Schema.String,
  nonce: Schema.String,
  verifier: Schema.String,
}));

export class ChatGPTError extends Schema.TaggedError<ChatGPTError>()("ChatGPTError", {
  message: Schema.String,
  invalidRefresh: Schema.optionalKey(Schema.Boolean),
}) {}

const reconnectMessage = "Reconnect ChatGPT in Settings → Models to use your plan.";
const reconnect = () => new ChatGPTError({ message: reconnectMessage });

export function chatGPTClient() {
  const clientId = process.env.CHATGPT_CLIENT_ID?.trim();
  const redirectUri = process.env.CHATGPT_REDIRECT_URI?.trim();
  return clientId && redirectUri ? { clientId, redirectUri } : undefined;
}

export function deviceLoginEnabled() {
  return process.env.CHATGPT_DEVICE_LOGIN !== "false" && !process.env.CHATGPT_CLIENT_ID?.trim()
    && !process.env.CHATGPT_REDIRECT_URI?.trim() && !process.env.CHATGPT_CLIENT_SECRET?.trim();
}

export const codexConfig = (timeout = 10_000) => resolveConfig({
  originator: "autopr",
  fetch: (url, init) => fetch(url, { ...init, redirect: "error", signal: init?.signal ?? AbortSignal.timeout(timeout) }),
});

const OpenAIEndpoint = Schema.String.check(Schema.isStartingWith(`${issuer}/`));
const Discovery = Schema.Struct({
  issuer: Schema.Literal(issuer),
  authorization_endpoint: OpenAIEndpoint,
  token_endpoint: OpenAIEndpoint,
  jwks_uri: OpenAIEndpoint,
  revocation_endpoint: Schema.optionalKey(OpenAIEndpoint),
});

export const discover = Effect.tryPromise({
  try: async () => {
    const response = await fetch(`${issuer}/.well-known/openid-configuration`, { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error();
    return Schema.decodeUnknownSync(Discovery)(await response.json());
  },
  catch: () => new ChatGPTError({ message: "Could not reach ChatGPT sign-in." }),
});

export const transactionKey = (auth: WorkOSAuth) => hash(JSON.stringify([auth.user.id, auth.sessionId]));

export const startChatGPT = Effect.fn("startChatGPT")(function* (auth: WorkOSAuth) {
  const client = chatGPTClient();
  if (!client || !auth.sessionId) return yield* reconnect();
  const { authorization_endpoint } = yield* discover;
  const state = random();
  const previous = (yield* readHarnessKeys(auth.user.id)).chatgpt?.id;
  const attempt = { ...client, state, nonce: random(), verifier: random(), ...(previous ? { previous } : {}) };
  yield* attempts.set(transactionKey(auth), attempt, "15 minutes");
  const url = new URL(authorization_endpoint);
  url.search = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    response_type: "code",
    scope: `openid profile email offline_access resource.invoke ${planScope}`,
    resource: CHATGPT_RESOURCE,
    state,
    nonce: attempt.nonce,
    code_challenge: hash(attempt.verifier),
    code_challenge_method: "S256",
  }).toString();
  return url.toString();
});

function postForm(url: string, clientId: string, fields: Record<string, string>) {
  const secret = clientId === chatGPTClient()?.clientId ? process.env.CHATGPT_CLIENT_SECRET?.trim() : undefined;
  return fetch(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: secret ? { Authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}` } : {},
    body: new URLSearchParams({ client_id: clientId, ...fields }),
  });
}

const TokenResponse = Schema.Struct({
  access_token: Schema.NonEmptyString,
  expires_in: Schema.Finite.check(Schema.isGreaterThan(0)),
  refresh_token: Schema.optionalKey(Schema.NonEmptyString),
  id_token: Schema.optionalKey(Schema.NonEmptyString),
  scope: Schema.optionalKey(Schema.String),
});

const invalidGrant = Schema.Literals([
  "invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused",
]);
const invalidRefresh = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  error: Schema.Union([invalidGrant, Schema.Struct({ code: invalidGrant })]),
})));

function refreshError(body?: string) {
  return body && Option.isSome(invalidRefresh(body))
    ? new ChatGPTError({ message: reconnectMessage, invalidRefresh: true }) : reconnect();
}

function exchange(endpoint: string, clientId: string, grant: Record<string, string>) {
  return Effect.tryPromise({
    try: async () => {
      const response = await postForm(endpoint, clientId, { ...grant, resource: CHATGPT_RESOURCE });
      if (!response.ok) throw refreshError(grant.grant_type === "refresh_token" ? await response.text() : undefined);
      const tokens = Schema.decodeUnknownSync(TokenResponse)(await response.json());
      if (grant.grant_type === "authorization_code" || tokens.scope !== undefined) {
        const scopes = tokens.scope?.split(/\s+/) ?? [];
        if (!scopes.includes(planScope) || !scopes.includes("resource.invoke")) throw reconnect();
      }
      return tokens;
    },
    catch: (error) => error instanceof ChatGPTError ? error : reconnect(),
  });
}

export const verifyChatGPTIdentity = Effect.fnUntraced(function* (idToken: string, jwks: string, audience: string, nonce?: string) {
  const { payload } = yield* Effect.tryPromise({
    try: () => jwtVerify(idToken, createRemoteJWKSet(new URL(jwks)), {
      algorithms: ["RS256"], issuer, audience, requiredClaims: ["exp", "iat", "sub"],
    }),
    catch: reconnect,
  });
  if (typeof payload.sub !== "string" || !payload.sub || (nonce !== undefined && payload.nonce !== nonce)) return yield* reconnect();
  if ((payload.azp !== undefined || (Array.isArray(payload.aud) && payload.aud.length > 1)) && payload.azp !== audience) return yield* reconnect();
  return { sub: payload.sub, email: payload.email, emailVerified: payload.email_verified };
});

export const finishChatGPT = Effect.fn("finishChatGPT")(function* (auth: WorkOSAuth, params: URLSearchParams) {
  const client = chatGPTClient();
  if (!client || !auth.sessionId) return yield* reconnect();
  if ((params.has("iss") && params.get("iss") !== issuer) || (params.has("client_id") && params.get("client_id") !== client.clientId)) return yield* reconnect();
  const attempt = Option.getOrUndefined(yield* attempts.take(transactionKey(auth), (stored) =>
    stored.state === params.get("state") && stored.clientId === client.clientId && stored.redirectUri === client.redirectUri));
  const code = params.get("code");
  if (!attempt || params.has("error") || !code) return yield* reconnect();
  const config = yield* discover;
  const tokens = yield* exchange(config.token_endpoint, client.clientId, {
    grant_type: "authorization_code", code, code_verifier: attempt.verifier, redirect_uri: client.redirectUri,
  });
  if (!tokens.id_token || !tokens.refresh_token) return yield* reconnect();
  const { sub: subject } = yield* verifyChatGPTIdentity(tokens.id_token, config.jwks_uri, client.clientId, attempt.nonce);
  const session = {
    id: crypto.randomUUID(), clientId: client.clientId, subject,
    accessToken: tokens.access_token, refreshToken: tokens.refresh_token,
    expiresAt: (yield* Clock.currentTimeMillis) + tokens.expires_in * 1000,
  };
  yield* updateChatGPT(auth.user.id, (current) =>
    current?.id !== attempt.previous || (current && (current.subject !== session.subject || current.clientId !== session.clientId))
      ? Effect.fail(reconnect()) : Effect.succeed(session));
});

class RefreshBusy extends Schema.TaggedError<RefreshBusy>()("RefreshBusy", {}) {}

const refreshSession = Effect.fnUntraced(function* (current: ChatGPTSession) {
  if (current.codexAccountId) {
    const tokens = yield* Effect.tryPromise({
      try: () => refreshTokens(codexConfig(), current.refreshToken),
      catch: (error) => refreshError(error instanceof ChatGPTAuthError ? error.body : undefined),
    });
    if (!tokens.expiresAt || (tokens.accountId && tokens.accountId !== current.codexAccountId)) return yield* reconnect();
    return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken ?? current.refreshToken, expiresAt: tokens.expiresAt };
  }
  const config = yield* discover;
  const tokens = yield* exchange(config.token_endpoint, current.clientId, {
    grant_type: "refresh_token", refresh_token: current.refreshToken,
  });
  return {
    accessToken: tokens.access_token, refreshToken: tokens.refresh_token ?? current.refreshToken,
    expiresAt: (yield* Clock.currentTimeMillis) + tokens.expires_in * 1000,
  };
});

export const chatGPTSession = Effect.fn("chatGPTSession")(function* (userId: string, id: string, purpose: "inference" | "usage" = "inference") {
  const now = yield* Clock.currentTimeMillis;
  const current = (yield* readHarnessKeys(userId)).chatgpt;
  if (!current || current.id !== id || !current.refreshToken) return yield* reconnect();
  if (current.codexAccountId ? current.clientId !== DEFAULT_CLIENT_ID || process.env.CHATGPT_DEVICE_LOGIN === "false"
    : current.clientId !== chatGPTClient()?.clientId) return yield* reconnect();
  if (current.limitReached && purpose === "inference") return yield* new ChatGPTError({ message: CHATGPT_LIMIT_MESSAGE });
  if (current.expiresAt > now + 60_000) return current;
  const refreshingUntil = now + 30_000;
  yield* updateChatGPT(userId, (stored) =>
    stored?.id === id && stored.refreshToken === current.refreshToken && stored.expiresAt === current.expiresAt && (stored.refreshingUntil ?? 0) <= now
      ? Effect.succeed({ ...stored, refreshingUntil }) : Effect.fail(new RefreshBusy()));
  const tokens = yield* refreshSession(current).pipe(
    Effect.tapError((error) => updateChatGPT(userId, (stored) => {
      if (stored?.id !== id || stored.refreshingUntil !== refreshingUntil) return Effect.succeed(stored);
      const { refreshingUntil: _lease, ...session } = stored;
      return Effect.succeed(error.invalidRefresh ? { ...session, accessToken: "", refreshToken: "", expiresAt: 0, limitReached: false } : session);
    })),
  );
  const updated = yield* updateChatGPT(userId, (stored) => {
    if (stored?.id !== id || stored.refreshingUntil !== refreshingUntil) return Effect.fail(reconnect());
    const { refreshingUntil: _lease, ...session } = stored;
    return Effect.succeed({ ...session, ...tokens });
  });
  if (!updated.chatgpt) return yield* reconnect();
  if (updated.chatgpt.limitReached && purpose === "inference") return yield* new ChatGPTError({ message: CHATGPT_LIMIT_MESSAGE });
  return updated.chatgpt;
}, Effect.retry({ while: (error) => error instanceof RefreshBusy, schedule: Schedule.spaced("500 millis"), times: 35 }));

export const revokeChatGPT = Effect.fnUntraced(function* (clientId: string, refreshToken: string) {
  const { revocation_endpoint } = yield* discover;
  if (!revocation_endpoint) return false;
  const response = yield* Effect.tryPromise(() => postForm(revocation_endpoint, clientId, {
    token: refreshToken, token_type_hint: "refresh_token",
  }));
  return response.ok;
}, Effect.catch(() => Effect.succeed(false)));

export const disconnectChatGPT = Effect.fn("disconnectChatGPT")(function* (userId: string) {
  const current = (yield* readHarnessKeys(userId)).chatgpt;
  if (!current) return true;
  const now = yield* Clock.currentTimeMillis;
  yield* updateChatGPT<ChatGPTError | RefreshBusy>(userId, (stored) => {
    if (stored?.id !== current.id) return Effect.fail(reconnect());
    if (stored.refreshToken !== current.refreshToken || (stored.refreshingUntil ?? 0) > now) return Effect.fail(new RefreshBusy());
    return Effect.succeed(undefined);
  });
  return current.refreshToken ? yield* revokeChatGPT(current.clientId, current.refreshToken) : true;
}, Effect.retry({ while: (error) => error instanceof RefreshBusy, schedule: Schedule.spaced("500 millis"), times: 35 }));

const Models = Schema.Struct({
  models: Schema.Array(Schema.Struct({
    visibility: Schema.String,
    slug: Schema.NonEmptyString,
    display_name: Schema.NonEmptyString,
    supported_reasoning_levels: Schema.optionalKey(Schema.Array(Schema.Struct({ effort: Schema.String }))),
    default_reasoning_level: Schema.optionalKey(Schema.String),
  })),
});

export const chatGPTModels = Effect.fn("chatGPTModels")(function* (userId: string, id: string) {
  const { accessToken, codexAccountId } = yield* chatGPTSession(userId, id);
  const result = yield* Effect.tryPromise({
    try: async () => {
      const config = codexConfig();
      const response = codexAccountId
        ? await createCodexFetch({ config, getAuth: () => ({ accountId: codexAccountId, accessToken }) })(`${config.codexBaseUrl}/models`)
        : await fetch(`${CHATGPT_RESOURCE}/models`, {
            headers: { Authorization: `Bearer ${accessToken}` }, redirect: "error", signal: AbortSignal.timeout(10000),
          });
      if (!response.ok) throw new Error();
      return Schema.decodeUnknownSync(Models)(await response.json());
    },
    catch: reconnect,
  });
  const models = result.models.filter((model) => model.visibility === "list").map((model) => ({
    id: model.slug, label: model.display_name, chatgpt: true,
    reasoningEfforts: model.supported_reasoning_levels?.map(({ effort }) => effort).filter(isReasoningEffort) ?? [],
    ...(isReasoningEffort(model.default_reasoning_level) ? { defaultReasoningEffort: model.default_reasoning_level } : {}),
  }));
  if (!models.length) return yield* reconnect();
  return { models, defaultModel: models[0]!.id } satisfies ProviderModels;
});

const limit = Schema.Union([
  Schema.Struct({ code: Schema.Literals(["subscription_sharing_usage_limit_exceeded", "usage_limit_reached"]) }),
  Schema.Struct({ type: Schema.Literal("usage_limit_reached") }),
]);
const isLimit = Schema.is(Schema.Union([
  limit,
  Schema.Struct({ error: limit }),
  Schema.Struct({ response: Schema.Struct({ error: limit }) }),
]));

export function handleChatGPTLimit(pause: () => Promise<void>): NonNullable<LanguageModelMiddleware["wrapStream"]> {
  async function stop(): Promise<never> {
    await pause();
    throw new Error(CHATGPT_LIMIT_MESSAGE);
  }

  return async ({ doStream }) => {
    try {
      const result = await doStream();
      return {
        ...result,
        stream: result.stream.pipeThrough(new TransformStream({
          async transform(part, controller) {
            if (part.type === "error" && isLimit(part.error)) return stop();
            controller.enqueue(part);
          },
        })),
      };
    } catch (error) {
      if (APICallError.isInstance(error) && isLimit(error.data)) return stop();
      throw error;
    }
  };
}
