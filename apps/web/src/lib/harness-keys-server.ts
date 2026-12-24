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
  details: Schema.optionalKey(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String))),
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
const MAX_DETAIL_LENGTH = 2_000;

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

type Details = Readonly<Record<string, string>>;

const validDetails = Effect.fnUntraced(function* (provider: AgentProvider, given: Details) {
  const details: Record<string, string> = {};
  for (const [name, field] of Object.entries(MODEL_PROVIDERS[provider].fields ?? {})) {
    const value = given[name]?.trim() ?? "";
    if (!value && field.optional) continue;
    if (value.length > MAX_DETAIL_LENGTH || !field.pattern.test(value)) {
      return yield* new ApiError({
        status: 400,
        code: "INVALID_HARNESS_KEY",
        message: `Check the ${field.label}. It should look like ${field.placeholder}.`,
      });
    }
    details[name] = value;
  }
  return details;
});

function withDetails({ details: saved, ...keys }: HarnessKeys, provider: AgentProvider, next: Details): HarnessKeys {
  const { [provider]: _previous, ...others } = saved ?? {};
  const details = Object.keys(next).length > 0 ? { ...others, [provider]: next } : others;
  return Object.keys(details).length > 0 ? { ...keys, details } : keys;
}

export const saveHarnessKey = Effect.fnUntraced(function* (userId: string, provider: AgentProvider, value: string, given: Details = {}) {
  const key = yield* validHarnessKey(provider, value);
  const details = yield* validDetails(provider, given);
  yield* store.update(userId, (current) => Effect.succeed({
    value: withDetails({ ...Option.getOrElse(current, (): HarnessKeys => ({})), [provider]: key }, provider, details),
  }));
});

export const removeHarnessKey = (userId: string, provider: AgentProvider) =>
  store.update(userId, (current) => {
    const { [provider]: _removed, useOpenAIKey, ...rest } = Option.getOrElse(current, (): HarnessKeys => ({}));
    const kept = withDetails(rest, provider, {});
    return Effect.succeed({ value: useOpenAIKey && provider !== "openai" ? { ...kept, useOpenAIKey } : kept });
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
