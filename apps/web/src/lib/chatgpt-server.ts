import "@tanstack/react-start/server-only";

import { createHash, randomBytes } from "node:crypto";

import type { ProviderModels } from "@autopr/backend/convex/lib/agentModels";
import { isReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import { APICallError, type LanguageModelMiddleware } from "ai";
import { Clock, Effect, Option, Schedule, Schema } from "effect";
import { createRemoteJWKSet, jwtVerify } from "jose";

import { CHATGPT_LIMIT_MESSAGE } from "#/lib/chatgpt-usage";
import { readHarnessKeys, saveChatGPTGrant, updateChatGPT, type ChatGPTSession } from "#/lib/harness-keys-server";
import type { WorkOSAuth } from "#/lib/workos-session";
import { vaultStore } from "#/lib/workos-vault-store";

const issuer = "https://auth.openai.com";
export const CHATGPT_RESOURCE = "https://api.openai.com/v1";
const planScope = "chatgpt.tokens.use.direct";
const random = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("base64url");

const dynamicClient = "dynamic_agent_client";
const hosts = vaultStore("chatgpt-host", Schema.String);
const attempts = vaultStore("chatgpt-sign-in", Schema.Struct({
  clientId: Schema.String,
  redirectUri: Schema.String,
  hostId: Schema.optionalKey(Schema.String),
  previous: Schema.optionalKey(Schema.String),
  welcome: Schema.Boolean,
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

export function chatGPTClient(origin?: string) {
  const clientId = process.env.CHATGPT_CLIENT_ID?.trim();
  const redirectUri = process.env.CHATGPT_REDIRECT_URI?.trim();
  if (clientId || redirectUri || process.env.CHATGPT_CLIENT_SECRET?.trim()) {
    if (!clientId || clientId === dynamicClient || !redirectUri) return undefined;
    const callback = URL.parse(redirectUri);
    if (!callback || callback.origin + "/api/harness/chatgpt" !== redirectUri || (origin && callback.origin !== origin)) return undefined;
    return { clientId, redirectUri };
  }
  const app = URL.parse(process.env.WORKOS_REDIRECT_URI ?? "");
  if (app?.protocol !== "http:" || app.hostname !== "127.0.0.1" || (origin && app.origin !== origin)) return undefined;
  return { clientId: undefined, redirectUri: app.origin + "/api/harness/chatgpt" };
}

export function matchesChatGPTClient(session: ChatGPTSession, client: ReturnType<typeof chatGPTClient>) {
  if (!client || session.codexAccountId) return false;
  return client.clientId ? !session.hostId && session.clientId === client.clientId : Boolean(session.hostId);
}

const OpenAIEndpoint = Schema.String.check(Schema.isStartingWith(`${issuer}/`));
const Discovery = Schema.Struct({
  issuer: Schema.Literal(issuer),
  authorization_endpoint: OpenAIEndpoint,
  token_endpoint: OpenAIEndpoint,
  jwks_uri: OpenAIEndpoint,
  revocation_endpoint: Schema.optionalKey(OpenAIEndpoint),
});

const discover = Effect.tryPromise({
  try: async () => {
    const response = await fetch(`${issuer}/.well-known/openid-configuration`, { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error();
    return Schema.decodeUnknownSync(Discovery)(await response.json());
  },
  catch: () => new ChatGPTError({ message: "Could not reach ChatGPT sign-in." }),
});

const transactionKey = (auth: WorkOSAuth) => hash(JSON.stringify([auth.user.id, auth.sessionId]));

export const startChatGPT = Effect.fn("startChatGPT")(function* (auth: WorkOSAuth, origin: string, accountId?: string | null) {
  const client = chatGPTClient(origin);
  if (!client || !auth.sessionId) return yield* reconnect();
  const { authorization_endpoint } = yield* discover;
  const { chatgpt, chatgptAccounts, usedChatGPT } = yield* readHarnessKeys(auth.user.id);
  if (chatgpt && !matchesChatGPTClient(chatgpt, client)) return yield* reconnect();
  const clientId = client.clientId ?? chatgpt?.clientId ?? accountId ?? dynamicClient;
  const account = chatgptAccounts?.find((entry) => entry.clientId === clientId && entry.local === !client.clientId);
  if (accountId != null && (client.clientId || account?.clientId !== accountId)) return yield* reconnect();
  const hostId = client.clientId ? undefined : yield* hosts.update("installation", (current) =>
    Effect.succeed({ value: Option.getOrElse(current, () => `urn:uuid:${crypto.randomUUID()}`) }));
  const attempt = {
    clientId, redirectUri: client.redirectUri, welcome: !usedChatGPT && !chatgpt, state: random(), nonce: random(), verifier: random(),
    ...(hostId && { hostId }), ...(chatgpt && { previous: chatgpt.id }),
  };
  yield* attempts.set(transactionKey(auth), attempt, "15 minutes");
  const url = new URL(authorization_endpoint);
  url.search = new URLSearchParams({
    client_id: clientId,
    ...(hostId && { ext_agent_host_id: hostId }),
    ...(clientId === dynamicClient && { agent_name_hint: "Autopr" }),
    ...(chatgpt?.idToken && { id_token_hint: chatgpt.idToken }),
    ...(account?.needsConsent && { prompt: "consent" }),
    redirect_uri: client.redirectUri,
    response_type: "code",
    scope: `openid profile email offline_access resource.invoke ${planScope}`,
    resource: CHATGPT_RESOURCE,
    state: attempt.state,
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
  token_type: Schema.String.check(Schema.isPattern(/^Bearer$/i)),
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
      if (grant.grant_type === "refresh_token" && tokens.scope !== undefined && !hasPlanAccess(tokens.scope)) {
        throw new ChatGPTError({ message: reconnectMessage, invalidRefresh: true });
      }
      return tokens;
    },
    catch: (error) => error instanceof ChatGPTError ? error : reconnect(),
  });
}

function hasPlanAccess(scope?: string) {
  const scopes = scope?.split(/\s+/) ?? [];
  return scopes.includes(planScope) && scopes.includes("resource.invoke");
}

const verifyChatGPTIdentity = Effect.fnUntraced(function* (idToken: string, jwks: string, audience: string, nonce: string) {
  const { payload } = yield* Effect.tryPromise({
    try: () => jwtVerify(idToken, createRemoteJWKSet(new URL(jwks)), {
      algorithms: ["RS256"], issuer, audience, requiredClaims: ["exp", "iat", "sub"],
    }),
    catch: reconnect,
  });
  if (typeof payload.sub !== "string" || !payload.sub || payload.nonce !== nonce) return yield* reconnect();
  if ((payload.azp !== undefined || (Array.isArray(payload.aud) && payload.aud.length > 1)) && payload.azp !== audience) return yield* reconnect();
  return { subject: payload.sub, ...(typeof payload.email === "string" && { email: payload.email }) };
});

export const finishChatGPT = Effect.fn("finishChatGPT")(function* (auth: WorkOSAuth, callback: URL) {
  const client = chatGPTClient(callback.origin);
  if (!client || !auth.sessionId || callback.origin + callback.pathname !== client.redirectUri) return yield* reconnect();
  const params = callback.searchParams;
  const attempt = Option.getOrUndefined(yield* attempts.take(transactionKey(auth), (stored) =>
    stored.state === params.get("state") && stored.redirectUri === client.redirectUri
      && (client.clientId ? !stored.hostId && stored.clientId === client.clientId : Boolean(stored.hostId))));
  const code = params.get("code");
  if (!attempt || params.has("error") || !code || (params.has("iss") && params.get("iss") !== issuer)) return yield* reconnect();
  const issued = params.get("client_id");
  const clientId = attempt.clientId === dynamicClient ? issued : attempt.clientId;
  if (!clientId || /\s/.test(clientId) || clientId === dynamicClient || (issued !== null && issued !== clientId)) return yield* reconnect();
  const config = yield* discover;
  const tokens = yield* exchange(config.token_endpoint, clientId, {
    grant_type: "authorization_code", code, code_verifier: attempt.verifier, redirect_uri: attempt.redirectUri,
  });
  if (!tokens.id_token) return yield* reconnect();
  const identity = yield* verifyChatGPTIdentity(tokens.id_token, config.jwks_uri, clientId, attempt.nonce);
  const account = { ...identity, clientId, local: Boolean(attempt.hostId), needsConsent: !hasPlanAccess(tokens.scope) };
  if (account.needsConsent) {
    yield* saveChatGPTGrant(auth.user.id, attempt.previous, account);
    if (tokens.refresh_token) yield* revokeChatGPT(clientId, tokens.refresh_token);
    return "consent";
  }
  if (!tokens.refresh_token || !tokens.scope) return yield* reconnect();
  const session = {
    id: crypto.randomUUID(), clientId, subject: identity.subject, scope: tokens.scope,
    ...(attempt.hostId && { hostId: attempt.hostId }),
    idToken: tokens.id_token, accessToken: tokens.access_token, refreshToken: tokens.refresh_token,
    expiresAt: (yield* Clock.currentTimeMillis) + tokens.expires_in * 1000,
  };
  yield* saveChatGPTGrant(auth.user.id, attempt.previous, account, session).pipe(
    Effect.tapError(() => revokeChatGPT(clientId, session.refreshToken)),
  );
  return attempt.welcome ? "welcome" : "connected";
});

class RefreshBusy extends Schema.TaggedError<RefreshBusy>()("RefreshBusy", {}) {}

const refreshSession = Effect.fnUntraced(function* (current: ChatGPTSession) {
  const config = yield* discover;
  const tokens = yield* exchange(config.token_endpoint, current.clientId, {
    grant_type: "refresh_token", refresh_token: current.refreshToken,
  });
  return {
    accessToken: tokens.access_token, refreshToken: tokens.refresh_token ?? current.refreshToken,
    ...(tokens.scope && { scope: tokens.scope }),
    expiresAt: (yield* Clock.currentTimeMillis) + tokens.expires_in * 1000,
  };
});

export const chatGPTSession = Effect.fn("chatGPTSession")(function* (userId: string, id: string) {
  const now = yield* Clock.currentTimeMillis;
  const current = (yield* readHarnessKeys(userId)).chatgpt;
  if (!current || current.id !== id || !current.refreshToken) return yield* reconnect();
  if (!matchesChatGPTClient(current, chatGPTClient())) return yield* reconnect();
  if (current.limitReached) return yield* new ChatGPTError({ message: CHATGPT_LIMIT_MESSAGE });
  if (current.expiresAt > now + 60_000) return current;
  const refreshingUntil = now + 30_000;
  yield* updateChatGPT(userId, (stored) =>
    stored?.id === id && stored.refreshToken === current.refreshToken && stored.expiresAt === current.expiresAt && (stored.refreshingUntil ?? 0) <= now
      ? Effect.succeed({ ...stored, refreshingUntil }) : Effect.fail(new RefreshBusy()));
  const tokens = yield* refreshSession(current).pipe(
    Effect.tapError((error) => updateChatGPT(userId, (stored) => {
      if (stored?.id !== id || stored.refreshingUntil !== refreshingUntil) return Effect.succeed(stored);
      const { refreshingUntil: _lease, ...session } = stored;
      if (!error.invalidRefresh) return Effect.succeed(session);
      const { idToken: _hint, ...identity } = session;
      return Effect.succeed({ ...identity, accessToken: "", refreshToken: "", expiresAt: 0, limitReached: false });
    })),
  );
  const updated = yield* updateChatGPT(userId, (stored) => {
    if (stored?.id !== id || stored.refreshingUntil !== refreshingUntil) return Effect.fail(reconnect());
    const { refreshingUntil: _lease, ...session } = stored;
    return Effect.succeed({ ...session, ...tokens });
  });
  if (!updated.chatgpt) return yield* reconnect();
  if (updated.chatgpt.limitReached) return yield* new ChatGPTError({ message: CHATGPT_LIMIT_MESSAGE });
  return updated.chatgpt;
}, Effect.retry({ while: (error) => error instanceof RefreshBusy, schedule: Schedule.spaced("500 millis"), times: 35 }));

const revokeChatGPT = Effect.fnUntraced(function* (clientId: string, refreshToken: string) {
  const { revocation_endpoint } = yield* discover;
  if (!revocation_endpoint) return false;
  const response = yield* Effect.tryPromise(() => postForm(revocation_endpoint, clientId, {
    token: refreshToken, token_type_hint: "refresh_token",
  }));
  if (response.status >= 500) return yield* reconnect();
  return response.ok;
}, Effect.retry({ times: 2, schedule: Schedule.exponential("250 millis") }), Effect.catch(() => Effect.succeed(false)));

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
  const { accessToken } = yield* chatGPTSession(userId, id);
  const result = yield* Effect.tryPromise({
    try: async () => {
      const response = await fetch(`${CHATGPT_RESOURCE}/models`, {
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

const limit = Schema.Struct({ code: Schema.Literal("subscription_sharing_usage_limit_exceeded") });
const isLimit = Schema.is(Schema.Union([
  limit,
  Schema.Struct({ error: limit }),
  Schema.Struct({ response: Schema.Struct({ error: limit }) }),
]));

export function handleChatGPTLimit(pause: () => Promise<void>): NonNullable<LanguageModelMiddleware["wrapStream"]> {
  async function limitError() {
    await pause();
    return new Error(CHATGPT_LIMIT_MESSAGE);
  }

  return async ({ doStream }) => {
    try {
      const result = await doStream();
      return {
        ...result,
        stream: result.stream.pipeThrough(new TransformStream({
          async transform(part, controller) {
            controller.enqueue(part.type === "error" && isLimit(part.error)
              ? { type: "error", error: await limitError() }
              : part);
          },
        })),
      };
    } catch (error) {
      if (APICallError.isInstance(error) && isLimit(error.data)) throw await limitError();
      throw error;
    }
  };
}
