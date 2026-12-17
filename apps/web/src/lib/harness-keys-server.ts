import "@tanstack/react-start/server-only";

import { PROVIDER_LABELS } from "@autopr/backend/convex/lib/agentModels";
import { AGENT_PROVIDERS, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { Effect, Option, Schema } from "effect";

import { ApiError } from "#/lib/api-route-server";
import { vaultStore } from "#/lib/workos-vault-store";

const ChatGPTSession = Schema.Struct({
  id: Schema.String,
  clientId: Schema.String,
  subject: Schema.String,
  accessToken: Schema.String,
  refreshToken: Schema.String,
  expiresAt: Schema.Number,
  refreshingUntil: Schema.optionalKey(Schema.Number),
});
export type ChatGPTSession = typeof ChatGPTSession.Type;

const HarnessKeys = Schema.Struct({
  chatgpt: Schema.optionalKey(ChatGPTSession),
  anthropic: Schema.optionalKey(Schema.String),
  openai: Schema.optionalKey(Schema.String),
});
export type HarnessKeys = typeof HarnessKeys.Type;

const store = vaultStore("harness-keys", HarnessKeys);

export const updateChatGPT = <E>(userId: string, change: (session: ChatGPTSession | undefined) => Effect.Effect<ChatGPTSession | undefined, E>) =>
  store.update(userId, (current) => {
    const { chatgpt, ...keys } = Option.getOrElse(current, (): HarnessKeys => ({}));
    return Effect.map(change(chatgpt), (session) => ({ value: session ? { ...keys, chatgpt: session } : keys }));
  });

const KEY_PREFIXES: Record<AgentProvider, string> = { anthropic: "sk-ant-", openai: "sk-" };
const MAX_KEY_LENGTH = 512;

export const readHarnessKeys = (userId: string) =>
  Effect.map(store.get(userId), Option.getOrElse((): HarnessKeys => ({})));

export function validHarnessKey(provider: AgentProvider, value: string) {
  const key = value.trim();
  if (!key.startsWith(KEY_PREFIXES[provider]) || key.length > MAX_KEY_LENGTH || /\s/.test(key)) {
    return Effect.fail(new ApiError({
      status: 400,
      code: "INVALID_HARNESS_KEY",
      message: `That does not look like an ${PROVIDER_LABELS[provider]} API key. It should start with ${KEY_PREFIXES[provider]}.`,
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
    const { [provider]: _removed, ...rest } = Option.getOrElse(current, (): HarnessKeys => ({}));
    return Effect.succeed({ value: rest });
  });

export function providersWithKeys(keys: HarnessKeys): AgentProvider[] {
  return AGENT_PROVIDERS.filter((provider) => Boolean(keys[provider] || (provider === "openai" && keys.chatgpt)));
}

export function harnessKeyHints(keys: HarnessKeys) {
  const hints: Partial<Record<AgentProvider, { hint: string }>> = {};
  for (const provider of AGENT_PROVIDERS) {
    const key = keys[provider];
    if (key) hints[provider] = { hint: key.slice(-4) };
  }
  return hints;
}

export class ProviderKeyMissing extends Schema.TaggedError<ProviderKeyMissing>()("ProviderKeyMissing", {
  provider: Schema.Literals(AGENT_PROVIDERS),
}) {
  override get message() {
    return `Add an ${PROVIDER_LABELS[this.provider]} API key in Settings → Models to run this model.`;
  }
}

export function requireHarnessKey(keys: HarnessKeys, provider: AgentProvider) {
  const key = keys[provider];
  return key ? Effect.succeed(key) : Effect.fail(new ProviderKeyMissing({ provider }));
}
