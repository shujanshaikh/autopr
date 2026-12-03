import { describe, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { beforeEach, expect } from "vite-plus/test";

import {
  harnessEnv,
  harnessEnvHash,
  harnessesWithKeys,
  harnessKeyHints,
  readHarnessKeys,
  removeHarnessKey,
  saveHarnessKey,
} from "./harness-keys-server";
import { fakeWorkOSLayer, resetFakeVault } from "./workos-vault-store.fake";

beforeEach(() => resetFakeVault());

describe("harness keys", () => {
  it.effect("saves each user's keys apart and hands the machine only the keys it has", () => Effect.gen(function* () {
    yield* saveHarnessKey("user-1", "anthropic", "  sk-ant-api03-abcd1234  ");
    yield* saveHarnessKey("user-2", "openai", "sk-proj-zzzz9999");

    const keys = yield* readHarnessKeys("user-1");
    expect(keys).toEqual({ anthropic: "sk-ant-api03-abcd1234" });
    expect(harnessesWithKeys(keys)).toEqual(["claude-code"]);
    expect(harnessKeyHints(keys)).toEqual({ anthropic: { hint: "1234" } });
    expect(harnessEnv(keys)).toEqual({ BASH_ENV: "/home/user/.autopr/env", ANTHROPIC_API_KEY: "sk-ant-api03-abcd1234" });

    yield* saveHarnessKey("user-1", "openai", "sk-proj-5678");
    yield* removeHarnessKey("user-1", "anthropic");
    expect(yield* readHarnessKeys("user-1")).toEqual({ openai: "sk-proj-5678" });
    expect(yield* readHarnessKeys("user-2")).toEqual({ openai: "sk-proj-zzzz9999" });
  }).pipe(Effect.provide(fakeWorkOSLayer)));

  it.effect("refuses a value that is not that provider's key", () => Effect.gen(function* () {
    const wrongPrefix = yield* Effect.exit(saveHarnessKey("user-1", "openai", "key_WnvKOfw0lBZTX6pk"));
    const anthropicAsOpenAI = yield* Effect.exit(saveHarnessKey("user-1", "anthropic", "sk-proj-1234"));
    expect(Exit.isFailure(wrongPrefix) && Exit.isFailure(anthropicAsOpenAI)).toBe(true);
    expect(yield* readHarnessKeys("user-1")).toEqual({});
  }).pipe(Effect.provide(fakeWorkOSLayer)));

  it("changes the env hash when a key changes and ignores key order", () => {
    const first = harnessEnvHash({ ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "b" });
    expect(harnessEnvHash({ OPENAI_API_KEY: "b", ANTHROPIC_API_KEY: "a" })).toBe(first);
    expect(harnessEnvHash({ ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "c" })).not.toBe(first);
  });
});
