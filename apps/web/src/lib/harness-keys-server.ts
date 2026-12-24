import "@tanstack/react-start/server-only";

import { PROVIDER_LABELS } from "@autopr/backend/convex/lib/agentModels";
import { MODEL_PROVIDERS } from "@autopr/backend/convex/lib/modelProviders";
import { AGENT_PROVIDERS, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { Effect, Option, Schema } from "effect";

import { ApiError } from "#/lib/api-route-server";
import { vaultStore } from "#/lib/workos-vault-store";

const ChatGPTSession = Schema.Struct({
  id: Schema.String,
  clientId: Schema.String,
  subject: Schema.String,
  codexAccountId: Schema.optionalKey(Schema.String),
  accessToken: Schema.String,
  refreshToken: Schema.String,
  expiresAt: Schema.Number,
  limitReached: Schema.optionalKey(Schema.Boolean),
  refreshingUntil: Schema.optionalKey(Schema.Number),
});
export type ChatGPTSession = typeof ChatGPTSession.Type;

const ProviderKeys = Object.fromEntries(
  AGENT_PROVIDERS.map((provider) => [provider, Schema.optionalKey(Schema.String)]),
) as Record<AgentProvider, Schema.optionalKey<typeof Schema.String>>;

const HarnessKeys = Schema.Struct({
  chatgpt: Schema.optionalKey(ChatGPTSession),
  useOpenAIKey: Schema.optionalKey(Schema.Boolean),
  ...ProviderKeys,
});
export type HarnessKeys = typeof HarnessKeys.Type;

const store = vaultStore("harness-keys", HarnessKeys);

export const updateChatGPT = <E>(userId: string, change: (session: ChatGPTSession | undefined) => Effect.Effect<ChatGPTSession | undefined, E>) =>
  store.update(userId, (current) => {
    const { chatgpt, useOpenAIKey, ...keys } = Option.getOrElse(current, (): HarnessKeys => ({}));
    return Effect.map(change(chatgpt), (session) => ({
      value: session ? { ...keys, chatgpt: session, ...(useOpenAIKey && session.id === chatgpt?.id ? { useOpenAIKey } : {}) } : keys,
    }));
  });

export function activeChatGPT(keys: HarnessKeys) {
  return keys.useOpenAIKey && keys.openai ? undefined : keys.chatgpt;
}

export const selectOpenAISource = (userId: string, source: "key" | "chatgpt") =>
  store.update(userId, (current) => {
    const keys = Option.getOrUndefined(current);
    if (!keys?.chatgpt || (source === "key" && !keys.openai)) {
      return Effect.fail(new ApiError({ status: 409, code: "SOURCE_MISSING", message: "Connect this option before using it." }));
    }
    const { useOpenAIKey: _previous, ...rest } = keys;
    return Effect.succeed({ value: source === "key"
      ? { ...rest, useOpenAIKey: true }
      : { ...rest, chatgpt: { ...keys.chatgpt, limitReached: false } } });
  });

const MIN_KEY_LENGTH = 16;
const MAX_KEY_LENGTH = 512;

export const readHarnessKeys = (userId: string) =>
  Effect.map(store.get(userId), Option.getOrElse((): HarnessKeys => ({})));

export function validHarnessKey(provider: AgentProvider, value: string) {
  const key = value.trim();
  const { label, keyPrefixes } = MODEL_PROVIDERS[provider];
  const known = keyPrefixes?.some((prefix) => key.startsWith(prefix)) ?? key.length >= MIN_KEY_LENGTH;
  if (!known || key.length > MAX_KEY_LENGTH || !/^[\x21-\x7e]+$/.test(key)) {
    return Effect.fail(new ApiError({
      status: 400,
      code: "INVALID_HARNESS_KEY",
      message: `That does not look like an API key from ${label}.${keyPrefixes ? ` It should start with ${keyPrefixes.join(" or ")}.` : ""}`,
    }));
  }
  return Effect.succeed(key);
}

export const saveHarnessKey = Effect.fnUntraced(function* (userId: string, provider: AgentProvider, value: string) {
  const key = yield* validHarnessKey(provider, value);
  yield* store.update(userId, (current) => Effect.succeed({ value: { ...Option.getOrElse(current, () => ({})), [provider]: key } }));
});

export const removeHarnessKey = (userId: string, provider: AgentProvider) =>
  store.update(userId, (current) => {
    const { [provider]: _removed, useOpenAIKey, ...rest } = Option.getOrElse(current, (): HarnessKeys => ({}));
    return Effect.succeed({ value: useOpenAIKey && provider !== "openai" ? { ...rest, useOpenAIKey } : rest });
  });

export function providersWithKeys(keys: HarnessKeys): AgentProvider[] {
  return AGENT_PROVIDERS.filter((provider) => Boolean(keys[provider] || (provider === "openai" && keys.chatgpt)));
}

export function harnessKeyHints(keys: HarnessKeys) {
  return Object.fromEntries(AGENT_PROVIDERS.flatMap((provider) => keys[provider] ? [[provider, { hint: keys[provider].slice(-4) }]] : [])) as
    Partial<Record<AgentProvider, { hint: string }>>;
}

export class ProviderKeyMissing extends Schema.TaggedError<ProviderKeyMissing>()("ProviderKeyMissing", {
  provider: Schema.Literals(AGENT_PROVIDERS),
}) {
  override get message() {
    return `Add your ${PROVIDER_LABELS[this.provider]} API key in Settings → Models to run this model.`;
  }
}

export function requireHarnessKey(keys: HarnessKeys, provider: AgentProvider) {
  const key = keys[provider];
  return key ? Effect.succeed(key) : Effect.fail(new ProviderKeyMissing({ provider }));
}
