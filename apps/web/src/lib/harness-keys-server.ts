import "@tanstack/react-start/server-only";

import { createHash } from "node:crypto";

import { SANDBOX_ENV_FILE } from "@autopr/agent/sandbox";
import { HARNESS_KEYS, type HarnessKeyName } from "@autopr/backend/convex/lib/agentModels";
import { AGENT_PROVIDERS, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { Effect, Option, Schema } from "effect";

import { ApiError } from "#/lib/api-route-server";
import { vaultStore } from "#/lib/workos-vault-store";

const HarnessKeys = Schema.Struct({
  anthropic: Schema.optionalKey(Schema.String),
  openai: Schema.optionalKey(Schema.String),
});
export type HarnessKeys = typeof HarnessKeys.Type;

const store = vaultStore("harness-keys", HarnessKeys);

const KEY_PREFIXES: Record<HarnessKeyName, string> = { anthropic: "sk-ant-", openai: "sk-" };
const MAX_KEY_LENGTH = 512;

export const readHarnessKeys = (userId: string) =>
  Effect.map(store.get(userId), Option.getOrElse((): HarnessKeys => ({})));

export function validHarnessKey(name: HarnessKeyName, value: string) {
  const key = value.trim();
  if (!key.startsWith(KEY_PREFIXES[name]) || key.length > MAX_KEY_LENGTH || /\s/.test(key)) {
    return Effect.fail(new ApiError({
      status: 400,
      code: "INVALID_HARNESS_KEY",
      message: `That does not look like an ${name === "anthropic" ? "Anthropic" : "OpenAI"} API key. It should start with ${KEY_PREFIXES[name]}.`,
    }));
  }
  return Effect.succeed(key);
}

export const saveHarnessKey = Effect.fnUntraced(function* (userId: string, name: HarnessKeyName, value: string) {
  const key = yield* validHarnessKey(name, value);
  yield* store.update(userId, (current) => Effect.succeed({ value: { ...Option.getOrElse(current, () => ({})), [name]: key } }));
});

export const removeHarnessKey = (userId: string, name: HarnessKeyName) =>
  store.update(userId, (current) => {
    const { [name]: _removed, ...rest } = Option.getOrElse(current, (): HarnessKeys => ({}));
    return Effect.succeed({ value: rest });
  });

export function harnessesWithKeys(keys: HarnessKeys): AgentProvider[] {
  return AGENT_PROVIDERS.filter((harness) => Boolean(keys[HARNESS_KEYS[harness].name]));
}

export function harnessKeyHints(keys: HarnessKeys) {
  return Object.fromEntries(Object.entries(keys).flatMap(([name, key]) => key ? [[name, { hint: key.slice(-4) }]] : [])) as
    Partial<Record<HarnessKeyName, { hint: string }>>;
}

export function harnessEnv(keys: HarnessKeys): Record<string, string> {
  return {
    BASH_ENV: SANDBOX_ENV_FILE,
    ...Object.fromEntries(AGENT_PROVIDERS.flatMap((harness) => {
      const key = keys[HARNESS_KEYS[harness].name];
      return key ? [[HARNESS_KEYS[harness].env, key]] : [];
    })),
  };
}

export function harnessEnvHash(env: Record<string, string>) {
  const entries = Object.entries(env).sort(([left], [right]) => left.localeCompare(right));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 32);
}

export function requireHarnessKey(keys: HarnessKeys, harness: AgentProvider) {
  return keys[HARNESS_KEYS[harness].name]
    ? Effect.void
    : Effect.fail(new ApiError({
        status: 409,
        code: "HARNESS_KEY_MISSING",
        message: `Add an ${HARNESS_KEYS[harness].label} API key in Settings to run ${harness === "codex" ? "Codex" : "Claude Code"}.`,
      }));
}
