import "@tanstack/react-start/server-only";

import { createHash, randomBytes } from "node:crypto";

import type { ProviderModels } from "@autopr/backend/convex/lib/agentModels";
import { isReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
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

const Discovery = Schema.Struct({
  issuer: Schema.Literal(issuer),
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  jwks_uri: Schema.String,
  revocation_endpoint: Schema.optionalKey(Schema.String),
});

const discover = Effect.tryPromise({
  try: async () => {
    const response = await fetch(`${issuer}/.well-known/openid-configuration`, { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error();
    const config = Schema.decodeUnknownSync(Discovery)(await response.json());
    for (const endpoint of [config.authorization_endpoint, config.token_endpoint, config.jwks_uri, config.revocation_endpoint]) {
      if (endpoint && new URL(endpoint).origin !== issuer) throw new Error();
    }
    return config;
  },
  catch: () => new ChatGPTError({ message: "Could not reach ChatGPT sign-in." }),
});

const transactionKey = (auth: WorkOSAuth) => hash(JSON.stringify([auth.user.id, auth.sessionId]));

export const startChatGPT = Effect.fn("startChatGPT")(function* (auth: WorkOSAuth) {
  const client = chatGPTClient();
  if (!client || !auth.sessionId) return yield* reconnect();
  const { authorization_endpoint } = yield* discover;
  const state = random();
  const attempt = { ...client, state, nonce: random(), verifier: random() };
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
  const secret = process.env.CHATGPT_CLIENT_SECRET?.trim();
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
  token_type: Schema.String,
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
      const tokens = Schema.decodeUnknownSync(TokenResponse)(await response.json());
      if (tokens.token_type.toLowerCase() !== "bearer") throw new Error();
      return tokens;
    },
    catch: reconnect,
  });
}

function permitsInference(scope: string | undefined) {
  const scopes = scope?.split(/\s+/);
  return scopes?.includes(planScope) && scopes.includes("resource.invoke");
}

export const finishChatGPT = Effect.fn("finishChatGPT")(function* (auth: WorkOSAuth, params: URLSearchParams) {
  const client = chatGPTClient();
  if (!client || !auth.sessionId) return yield* reconnect();
  const state = params.get("state");
  if (!state || (params.has("iss") && params.get("iss") !== issuer)) return yield* reconnect();
  const key = transactionKey(auth);
  const attempt = Option.getOrUndefined(yield* attempts.get(key));
  if (!attempt || attempt.state !== state || !(yield* attempts.removeIf(key, (pending) => pending.state === state))) {
    return yield* reconnect();
  }
  const code = params.get("code");
  if (attempt.clientId !== client.clientId
    || attempt.redirectUri !== client.redirectUri || params.has("error") || !code
    || (params.has("client_id") && params.get("client_id") !== client.clientId)) return yield* reconnect();
  const config = yield* discover;
  const tokens = yield* exchange(config.token_endpoint, client.clientId, {
    grant_type: "authorization_code", code, code_verifier: attempt.verifier, redirect_uri: attempt.redirectUri,
  });
  if (!tokens.id_token || !tokens.refresh_token || !permitsInference(tokens.scope)) return yield* reconnect();
  const idToken = tokens.id_token;
  const { payload } = yield* Effect.tryPromise({
    try: () => jwtVerify(idToken, createRemoteJWKSet(new URL(config.jwks_uri)), {
      algorithms: ["RS256"], issuer, audience: client.clientId, requiredClaims: ["exp", "iat", "sub", "nonce"],
    }),
    catch: reconnect,
  });
  if (typeof payload.sub !== "string" || !payload.sub || payload.nonce !== attempt.nonce || (payload.azp !== undefined && payload.azp !== client.clientId)
    || (Array.isArray(payload.aud) && payload.aud.length > 1 && !payload.azp)) return yield* reconnect();
  const session = {
    id: crypto.randomUUID(), clientId: client.clientId, subject: payload.sub,
    accessToken: tokens.access_token, refreshToken: tokens.refresh_token,
    expiresAt: (yield* Clock.currentTimeMillis) + tokens.expires_in * 1000,
  };
  yield* updateChatGPT(auth.user.id, (current) =>
    current && (current.subject !== session.subject || current.clientId !== session.clientId)
      ? Effect.fail(reconnect()) : Effect.succeed(session));
});

class RefreshBusy extends Schema.TaggedError<RefreshBusy>()("RefreshBusy", {}) {}

export const chatGPTAccessToken = Effect.fn("chatGPTAccessToken")(function* (userId: string, id: string) {
  const now = yield* Clock.currentTimeMillis;
  const current = (yield* readHarnessKeys(userId)).chatgpt;
  if (!current || current.id !== id || current.clientId !== chatGPTClient()?.clientId) return yield* reconnect();
  if (current.limitReached) return yield* new ChatGPTError({ message: CHATGPT_LIMIT_MESSAGE });
  if (current.expiresAt > now + 60_000) return current.accessToken;
  const refreshingUntil = now + 30_000;
  yield* updateChatGPT(userId, (stored) =>
    stored?.id === id && stored.expiresAt === current.expiresAt && (stored.refreshingUntil ?? 0) <= now
      ? Effect.succeed({ ...stored, refreshingUntil }) : Effect.fail(new RefreshBusy()));
  const tokens = yield* discover.pipe(
    Effect.flatMap(({ token_endpoint }) => exchange(token_endpoint, current.clientId, {
      grant_type: "refresh_token", refresh_token: current.refreshToken,
    })),
    Effect.tapError(() => updateChatGPT(userId, (stored) =>
      Effect.succeed(stored?.id === id && stored.refreshingUntil === refreshingUntil
        ? { ...current, ...(stored.limitReached && { limitReached: true }) } : stored))),
  );
  if (tokens.scope !== undefined && !permitsInference(tokens.scope)) return yield* reconnect();
  const next: ChatGPTSession = {
    id, clientId: current.clientId, subject: current.subject,
    accessToken: tokens.access_token, refreshToken: tokens.refresh_token ?? current.refreshToken,
    expiresAt: now + tokens.expires_in * 1000,
  };
  const updated = yield* updateChatGPT(userId, (stored) =>
    stored?.id === id && stored.refreshingUntil === refreshingUntil
      ? Effect.succeed(stored.limitReached ? { ...next, limitReached: true } : next) : Effect.fail(reconnect()));
  if (updated.chatgpt?.limitReached) return yield* new ChatGPTError({ message: CHATGPT_LIMIT_MESSAGE });
  return next.accessToken;
}, Effect.retry({ while: (error) => error instanceof RefreshBusy, schedule: Schedule.spaced("500 millis"), times: 35 }));

export const disconnectChatGPT = Effect.fn("disconnectChatGPT")(function* (userId: string) {
  const current = (yield* readHarnessKeys(userId)).chatgpt;
  if (!current) return true;
  yield* updateChatGPT(userId, (stored) => stored?.id === current.id ? Effect.succeed(undefined) : Effect.fail(reconnect()));
  return yield* discover.pipe(
    Effect.flatMap((config) => Effect.tryPromise(async () => {
      if (!config.revocation_endpoint) return false;
      const response = await postForm(config.revocation_endpoint, current.clientId, {
        token: current.refreshToken, token_type_hint: "refresh_token",
      });
      if (response.status >= 500) throw new Error();
      return response.status === 200;
    })),
    Effect.retry({ times: 1, schedule: Schedule.spaced("500 millis") }),
    Effect.catch(() => Effect.succeed(false)),
  );
});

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
  const token = yield* chatGPTAccessToken(userId, id);
  const result = yield* Effect.tryPromise({
    try: async () => {
      const response = await fetch(`${CHATGPT_RESOURCE}/models`, {
        headers: { Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(10000),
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
