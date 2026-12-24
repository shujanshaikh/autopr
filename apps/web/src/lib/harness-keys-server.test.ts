import { describe, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { beforeEach, expect } from "vite-plus/test";

import {
  harnessKeyHints,
  providersWithKeys,
  readHarnessKeys,
  removeHarnessKey,
  requireHarnessKey,
  saveHarnessKey,
} from "./harness-keys-server";
import { fakeWorkOSLayer, resetFakeVault } from "./workos-vault-store.fake";

beforeEach(() => resetFakeVault());

describe("harness keys", () => {
  it.effect("saves each user's keys apart and shows only a hint of them", () => Effect.gen(function* () {
    yield* saveHarnessKey("user-1", "anthropic", "  sk-ant-api03-abcd1234  ");
    yield* saveHarnessKey("user-2", "openai", "sk-proj-zzzz9999");

    const keys = yield* readHarnessKeys("user-1");
    expect(keys).toEqual({ anthropic: "sk-ant-api03-abcd1234" });
    expect(providersWithKeys(keys)).toEqual(["anthropic"]);
    expect(harnessKeyHints(keys)).toEqual({ anthropic: { hint: "1234" } });
    expect(yield* requireHarnessKey(keys, "anthropic")).toBe("sk-ant-api03-abcd1234");
    expect(Exit.isFailure(yield* Effect.exit(requireHarnessKey(keys, "openai")))).toBe(true);

    yield* saveHarnessKey("user-1", "openai", "sk-proj-5678");
    yield* removeHarnessKey("user-1", "anthropic");
    expect(yield* readHarnessKeys("user-1")).toEqual({ openai: "sk-proj-5678" });
    expect(yield* readHarnessKeys("user-2")).toEqual({ openai: "sk-proj-zzzz9999" });
  }).pipe(Effect.provide(fakeWorkOSLayer)));

  it.effect("accepts both kinds of Google key and nothing else as one", () => Effect.gen(function* () {
    yield* saveHarnessKey("user-1", "google", "AIzaSyTest1234");
    yield* saveHarnessKey("user-1", "google", "AQ.Ab8Test5678");
    const keys = yield* readHarnessKeys("user-1");
    expect(providersWithKeys(keys)).toEqual(["google"]);
    expect(harnessKeyHints(keys)).toEqual({ google: { hint: "5678" } });
    expect(yield* Effect.flip(saveHarnessKey("user-1", "google", "sk-proj-1234"))).toMatchObject({
      message: "That does not look like an API key from Google. It should start with AQ. or AIza.",
    });
  }).pipe(Effect.provide(fakeWorkOSLayer)));

  it.effect("keeps the extra details a provider needs, only while its key is saved", () => Effect.gen(function* () {
    const key = "bedrock-key-0123456789";
    expect(yield* Effect.flip(saveHarnessKey("user-1", "amazon-bedrock", key))).toMatchObject({
      message: "Check the AWS region. It should look like us-east-1.",
    });
    expect(Exit.isFailure(yield* Effect.exit(saveHarnessKey("user-1", "amazon-bedrock", key, { region: "evil.example/#" })))).toBe(true);

    yield* saveHarnessKey("user-1", "amazon-bedrock", key, { region: " eu-west-1 ", other: "dropped" });
    yield* saveHarnessKey("user-1", "openai", "sk-proj-5678");
    const keys = yield* readHarnessKeys("user-1");
    expect(keys).toEqual({ "amazon-bedrock": key, openai: "sk-proj-5678", details: { "amazon-bedrock": { region: "eu-west-1" } } });
    expect(providersWithKeys(keys)).toEqual(["openai", "amazon-bedrock"]);

    yield* removeHarnessKey("user-1", "amazon-bedrock");
    expect(yield* readHarnessKeys("user-1")).toEqual({ openai: "sk-proj-5678" });
  }).pipe(Effect.provide(fakeWorkOSLayer)));

  it.effect("accepts only public web addresses", () => Effect.gen(function* () {
    const save = (host: string) => Effect.exit(saveHarnessKey("user-1", "neon", "neon-key-0123456789", { host }));
    for (const host of ["https://branch.example.neon.tech", "https://gateway.example.com/v1/"]) {
      expect(Exit.isSuccess(yield* save(host))).toBe(true);
    }
    for (const host of [
      "http://gateway.example.com", "https://localhost", "https://127.0.0.1", "https://169.254.169.254/latest", "https://[::1]", "https://2130706433",
      "https://0x7f.0x0.0x0.0x1", "https://db.internal", "https://printer.local/v1", "https://user@example.com", "https://example.com:8443", "https://example.com/?a=1",
    ]) expect(Exit.isFailure(yield* save(host)), host).toBe(true);
  }).pipe(Effect.provide(fakeWorkOSLayer)));

  it.effect("refuses a value that is not that provider's key", () => Effect.gen(function* () {
    const wrongPrefix = yield* Effect.exit(saveHarnessKey("user-1", "openai", "key_WnvKOfw0lBZTX6pk"));
    const anthropicAsOpenAI = yield* Effect.exit(saveHarnessKey("user-1", "anthropic", "sk-proj-1234"));
    expect(Exit.isFailure(wrongPrefix) && Exit.isFailure(anthropicAsOpenAI)).toBe(true);
    expect(yield* readHarnessKeys("user-1")).toEqual({});
  }).pipe(Effect.provide(fakeWorkOSLayer)));
});
