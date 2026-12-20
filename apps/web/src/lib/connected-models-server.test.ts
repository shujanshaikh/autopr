import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("#/lib/harness-catalog-server", async () => {
  const { Effect } = await import("effect");
  const { parseModelCatalog } = await import("@autopr/backend/convex/lib/agentModels");
  return {
    modelCatalog: Effect.succeed(parseModelCatalog({
      "claude-code": {
        models: [
          { id: "claude-opus-5-5", label: "Opus 5.5", credentialIds: ["anthropic-api-key"] },
          { id: "claude-sonnet-5", label: "Sonnet", credentialIds: ["anthropic-api-key"] },
        ],
      },
      codex: { models: [{ id: "gpt-5.5", label: "GPT-5.5", credentialIds: ["openai-api-key"] }] },
    })),
  };
});

import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { afterEach, beforeEach } from "vite-plus/test";

import { connectedModels, formatConnectedModels, resolveModelChoice } from "./connected-models-server";
import { saveHarnessKey, updateChatGPT } from "./harness-keys-server";
import { fakeWorkOSLayer, resetFakeVault } from "./workos-vault-store.fake";

const asUser = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(fakeWorkOSLayer)) as Effect.Effect<A, E>;

const connectPlan = (limitReached: boolean) => asUser(updateChatGPT("user-1", () => Effect.succeed({
  id: "plan", clientId: "oaiapp_test", subject: "subject", accessToken: "secret-access", refreshToken: "secret-refresh",
  expiresAt: Date.now() + 3_600_000, limitReached,
})));

beforeEach(() => {
  resetFakeVault();
  vi.stubEnv("CHATGPT_CLIENT_ID", "oaiapp_test");
  vi.stubEnv("CHATGPT_REDIRECT_URI", "https://app.test/api/harness/chatgpt");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("connectedModels", () => {
  it.effect("offers only the models of providers the user connected, and says which provider is missing", () => Effect.gen(function* () {
    yield* asUser(saveHarnessKey("user-1", "anthropic", "sk-ant-test-1234"));

    expect(formatConnectedModels(yield* asUser(connectedModels("user-1")), "claude-sonnet-5")).toBe([
      "Connected models:",
      "- claude-opus-5-5 | Opus 5.5 | Anthropic",
      "- claude-sonnet-5 | Sonnet | Anthropic | your model",
      "OpenAI is not connected. The user can connect it in Settings → Models.",
    ].join("\n"));
  }));

  it.effect("offers the ChatGPT plan's own models in place of the key's", () => Effect.gen(function* () {
    yield* asUser(saveHarnessKey("user-1", "openai", "sk-test-1234"));
    yield* connectPlan(false);
    vi.stubGlobal("fetch", async () => Response.json({ models: [{ slug: "gpt-plan", display_name: "GPT Plan", visibility: "list" }] }));
    const connected = yield* asUser(connectedModels("user-1"));

    expect(connected.models.map((model) => model.modelId)).toEqual(["gpt-plan"]);
    expect(connected.unavailable).toEqual(["Anthropic is not connected. The user can connect it in Settings → Models."]);
  }));

  it.effect("offers no GPT models while the ChatGPT plan is at its limit, and says why", () => Effect.gen(function* () {
    yield* asUser(saveHarnessKey("user-1", "anthropic", "sk-ant-test-1234"));
    yield* connectPlan(true);
    const connected = yield* asUser(connectedModels("user-1"));

    expect(connected.models.map((model) => model.provider)).toEqual(["anthropic", "anthropic"]);
    expect(connected.unavailable).toEqual([expect.stringMatching(/limit/i)]);
  }));
});

describe("resolveModelChoice", () => {
  it.effect("finds a connected model by its ID or by the name the user sees", () => Effect.gen(function* () {
    yield* asUser(saveHarnessKey("user-1", "anthropic", "sk-ant-test-1234"));
    yield* asUser(saveHarnessKey("user-1", "openai", "sk-test-1234"));

    expect(yield* asUser(resolveModelChoice("user-1", undefined))).toBeUndefined();
    expect(yield* asUser(resolveModelChoice("user-1", "claude-opus-5-5"))).toEqual({ agentProvider: "anthropic", agentModel: "claude-opus-5-5" });
    expect(yield* asUser(resolveModelChoice("user-1", "GPT 5.5"))).toEqual({ agentProvider: "openai", agentModel: "gpt-5.5" });
  }));

  it.effect("refuses a model whose provider is not connected and lists what is", () => Effect.gen(function* () {
    yield* asUser(saveHarnessKey("user-1", "anthropic", "sk-ant-test-1234"));
    const refused = yield* Effect.flip(asUser(resolveModelChoice("user-1", "gpt-5.5")));

    expect(refused).toMatchObject({
      code: "UNKNOWN_MODEL",
      message: [
        "\"gpt-5.5\" is not a model the user has connected.",
        "",
        "Connected models:",
        "- claude-opus-5-5 | Opus 5.5 | Anthropic",
        "- claude-sonnet-5 | Sonnet | Anthropic",
        "OpenAI is not connected. The user can connect it in Settings → Models.",
      ].join("\n"),
    });
  }));
});
