import "@tanstack/react-start/server-only";

import { createHash, randomBytes } from "node:crypto";

import type { ProviderModels } from "@autopr/backend/convex/lib/agentModels";
import { isReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import { createCodexFetch, DEFAULT_CLIENT_ID, refreshTokens, resolveConfig } from "@opencoredev/loginwithchatgpt-core";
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
  state: Schema.String,
  nonce: Schema.String,
  verifier: Schema.String,
}));

export class ChatGPTError extends Schema.TaggedError<ChatGPTError>()("ChatGPTError", {
  message: Schema.String,
}) {}

const reconnect = () => new ChatGPTError({ message: "Reconnect ChatGPT in Settings → Models to use your plan." });

export function chatGPTClient() {
  const clientId = process.env.CHATGPT_CLIENT_ID?.trim();
  const redirectUri = process.env.CHATGPT_REDIRECT_URI?.trim();
  return clientId && redirectUri ? { clientId, redirectUri } : undefined;
}

export function deviceLoginEnabled() {
  return !chatGPTClient() && process.env.CHATGPT_DEVICE_LOGIN !== "false";
}

export const codexConfig = (timeout = 10_000) => resolveConfig({
  originator: "autopr",
  fetch: (url, init) => fetch(url, { ...init, redirect: "error", signal: init?.signal ?? AbortSignal.timeout(timeout) }),
});

const Discovery = Schema.Struct({
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  jwks_uri: Schema.String,
  revocation_endpoint: Schema.optionalKey(Schema.String),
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
  const attempt = { state, nonce: random(), verifier: random() };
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

function exchange(endpoint: string, clientId: string, grant: Record<string, string>) {
  return Effect.tryPromise({
    try: async () => {
      const response = await postForm(endpoint, clientId, { ...grant, resource: CHATGPT_RESOURCE });
      if (!response.ok) throw new Error();
      return Schema.decodeUnknownSync(TokenResponse)(await response.json());
    },
    catch: reconnect,
  });
}

export const verifyChatGPTIdentity = Effect.fnUntraced(function* (idToken: string, jwks: string, audience: string, nonce?: string) {
  const { payload } = yield* Effect.tryPromise({
    try: () => jwtVerify(idToken, createRemoteJWKSet(new URL(jwks)), {
      algorithms: ["RS256"], issuer, audience, requiredClaims: ["exp", "iat", "sub"],
    }),
    catch: reconnect,
  });
  if (!payload.sub || (nonce !== undefined && payload.nonce !== nonce)) return yield* reconnect();
  return payload.sub;
});

export const finishChatGPT = Effect.fn("finishChatGPT")(function* (auth: WorkOSAuth, params: URLSearchParams) {
  const client = chatGPTClient();
  if (!client || !auth.sessionId) return yield* reconnect();
  const attempt = Option.getOrUndefined(yield* attempts.take(transactionKey(auth)));
  const code = params.get("code");
  if (!attempt || attempt.state !== params.get("state") || !code) return yield* reconnect();
  const config = yield* discover;
  const tokens = yield* exchange(config.token_endpoint, client.clientId, {
    grant_type: "authorization_code", code, code_verifier: attempt.verifier, redirect_uri: client.redirectUri,
  });
  const scopes = tokens.scope?.split(/\s+/) ?? [];
  if (!tokens.id_token || !tokens.refresh_token || !scopes.includes(planScope) || !scopes.includes("resource.invoke")) return yield* reconnect();
  const subject = yield* verifyChatGPTIdentity(tokens.id_token, config.jwks_uri, client.clientId, attempt.nonce);
  const session = {
    id: crypto.randomUUID(), clientId: client.clientId, subject,
    accessToken: tokens.access_token, refreshToken: tokens.refresh_token,
    expiresAt: (yield* Clock.currentTimeMillis) + tokens.expires_in * 1000,
  };
  yield* updateChatGPT(auth.user.id, (current) =>
    current && (current.subject !== session.subject || current.clientId !== session.clientId)
      ? Effect.fail(reconnect()) : Effect.succeed(session));
});

class RefreshBusy extends Schema.TaggedError<RefreshBusy>()("RefreshBusy", {}) {}

const refreshSession = Effect.fnUntraced(function* (current: ChatGPTSession) {
  if (current.codexAccountId) {
    const tokens = yield* Effect.tryPromise({
      try: () => refreshTokens(codexConfig(), current.refreshToken),
      catch: reconnect,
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
  if (!current || current.id !== id) return yield* reconnect();
  if (current.codexAccountId ? current.clientId !== DEFAULT_CLIENT_ID || process.env.CHATGPT_DEVICE_LOGIN === "false"
    : current.clientId !== chatGPTClient()?.clientId) return yield* reconnect();
  if (current.limitReached && purpose === "inference") return yield* new ChatGPTError({ message: CHATGPT_LIMIT_MESSAGE });
  if (current.expiresAt > now + 60_000) return current;
  const refreshingUntil = now + 30_000;
  yield* updateChatGPT(userId, (stored) =>
    stored?.id === id && stored.expiresAt === current.expiresAt && (stored.refreshingUntil ?? 0) <= now
      ? Effect.succeed({ ...stored, refreshingUntil }) : Effect.fail(new RefreshBusy()));
  const tokens = yield* refreshSession(current).pipe(
    Effect.tapError(() => updateChatGPT(userId, (stored) =>
      Effect.succeed(stored?.id === id && stored.refreshingUntil === refreshingUntil
        ? { ...current, ...(stored.limitReached && { limitReached: true }) } : stored))),
  );
  const updated = yield* updateChatGPT(userId, (stored) =>
    stored?.id === id && stored.refreshingUntil === refreshingUntil
      ? Effect.succeed({ ...current, ...tokens, ...(stored.limitReached && { limitReached: true }) }) : Effect.fail(reconnect()));
  if (!updated.chatgpt) return yield* reconnect();
  if (updated.chatgpt.limitReached && purpose === "inference") return yield* new ChatGPTError({ message: CHATGPT_LIMIT_MESSAGE });
  return updated.chatgpt;
}, Effect.retry({ while: (error) => error instanceof RefreshBusy, schedule: Schedule.spaced("500 millis"), times: 35 }));

export const disconnectChatGPT = Effect.fn("disconnectChatGPT")(function* (userId: string) {
  const current = (yield* readHarnessKeys(userId)).chatgpt;
  if (!current) return true;
  const now = yield* Clock.currentTimeMillis;
  yield* updateChatGPT<ChatGPTError | RefreshBusy>(userId, (stored) => {
    if (stored?.id !== current.id) return Effect.fail(reconnect());
    if (stored.refreshToken !== current.refreshToken || (stored.refreshingUntil ?? 0) > now) return Effect.fail(new RefreshBusy());
    return Effect.succeed(undefined);
  });
  return yield* discover.pipe(
    Effect.flatMap((config) => Effect.tryPromise(async () => {
      if (!config.revocation_endpoint) return false;
      const response = await postForm(config.revocation_endpoint, current.clientId, {
        token: current.refreshToken, token_type_hint: "refresh_token",
      });
      return response.ok;
    })),
    Effect.catch(() => Effect.succeed(false)),
  );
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
  async function stop(cause: unknown): Promise<never> {
    await pause();
    throw new Error(CHATGPT_LIMIT_MESSAGE, { cause });
  }

  return async ({ doStream }) => {
    try {
      const result = await doStream();
      return {
        ...result,
        stream: result.stream.pipeThrough(new TransformStream({
          async transform(part, controller) {
            if (part.type === "error" && isLimit(part.error)) return stop(part.error);
            controller.enqueue(part);
          },
        })),
      };
    } catch (error) {
      if (APICallError.isInstance(error) && isLimit(error.data)) return stop(error);
      throw error;
    }
  };
}
