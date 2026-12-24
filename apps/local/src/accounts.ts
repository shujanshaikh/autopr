import type { AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { userPreferencesFrom, type GitConventions } from "@autopr/backend/convex/lib/userPreferences";
import { effectiveGitConventions } from "@autopr/runner/git-conventions";
import { Context, Effect, Layer, Schema } from "effect";

import { Store } from "./store";

export const Keys = Schema.Struct({
  anthropic: Schema.optional(Schema.String),
  openai: Schema.optional(Schema.String),
});
export type Keys = typeof Keys.Type;

export class KeyMissing extends Schema.TaggedError<KeyMissing>()("KeyMissing", { provider: Schema.String }) {
  override get message() {
    return `Add an ${this.provider === "openai" ? "OpenAI" : "Anthropic"} key for this computer in Settings, then send again.`;
  }
}

const hint = (key: string | undefined) => key ? { hint: key.slice(-4) } : undefined;

export class Accounts extends Context.Service<Accounts, {
  readonly key: (provider: AgentProvider) => Effect.Effect<string, KeyMissing>;
  readonly providers: () => AgentProvider[];
  readonly hints: () => { readonly anthropic?: { hint: string } | undefined; readonly openai?: { hint: string } | undefined };
  readonly setKeys: (keys: Keys) => Effect.Effect<void>;
  readonly conventions: () => GitConventions;
  readonly setConventions: (conventions: Partial<GitConventions>) => void;
}>()("@autopr/local/Accounts") {
  static readonly layer = Layer.effect(Accounts, Effect.gen(function* () {
    const store = yield* Store;
    let keys: Keys = {};
    let conventions = effectiveGitConventions(userPreferencesFrom(undefined));
    return Accounts.of({
      key: (provider) => {
        const key = keys[provider];
        return key ? Effect.succeed(key) : Effect.fail(new KeyMissing({ provider }));
      },
      providers: () => (["anthropic", "openai"] as const).filter((provider) => Boolean(keys[provider])),
      hints: () => ({ anthropic: hint(keys.anthropic), openai: hint(keys.openai) }),
      setKeys: (next) => Effect.suspend(() => {
        keys = next;
        return store.publish("keys");
      }),
      conventions: () => conventions,
      setConventions: (next) => {
        conventions = effectiveGitConventions(userPreferencesFrom(next));
      },
    });
  }));
}
