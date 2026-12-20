import { vi } from "vite-plus/test";

const fakes = vi.hoisted(() => ({ catalogDown: false }));

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("#/lib/harness-catalog-server", async () => {
  const { Effect } = await import("effect");
  const { parseModelCatalog } = await import("@autopr/backend/convex/lib/agentModels");
  const catalog = parseModelCatalog({
    "claude-code": {
      default: "sonnet",
      models: [
        { id: "opus-5-5", sdkId: "claude-opus-5-5", label: "Opus 5.5", credentialIds: ["anthropic-api-key"] },
        { id: "sonnet", sdkId: "claude-sonnet-5", label: "Sonnet", credentialIds: ["anthropic-api-key"] },
      ],
    },
    codex: { default: "gpt-5.5", models: [{ id: "gpt-5.5", label: "GPT-5.5", credentialIds: ["openai-api-key"] }] },
  });
  return { modelCatalog: Effect.suspend(() => fakes.catalogDown ? Effect.fail(new Error("catalog down")) : Effect.succeed(catalog)) };
});

import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { afterEach, beforeEach } from "vite-plus/test";

import { connectedModels, formatConnectedModels, resolveModelChoice } from "./connected-models-server";
import { saveHarnessKey, updateChatGPT } from "./harness-keys-server";
import { fakeWorkOSLayer, resetFakeVault } from "./workos-vault-store.fake";

const asUser = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(fakeWorkOSLayer)) as Effect.Effect<A, E>;

const connectPlan = (session: { limitReached?: boolean } = {}) => asUser(updateChatGPT("user-1", () => Effect.succeed({
  id: "plan", clientId: "oaiapp_test", subject: "subject", accessToken: "secret-access", refreshToken: "secret-refresh",
  expiresAt: Date.now() + 3_600_000, ...session,
})));

beforeEach(() => {
  fakes.catalogDown = false;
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
    const connected = yield* asUser(connectedModels("user-1"));

    expect(connected.models.map((model) => model.modelId)).toEqual(["claude-opus-5-5", "claude-sonnet-5"]);
    expect(formatConnectedModels(connected, "claude-sonnet-5")).toBe([
      "Connected models:",
      "- claude-opus-5-5 | Opus 5.5 | Anthropic",
      "- claude-sonnet-5 | Sonnet | Anthropic | your model",
      "OpenAI is not connected. The user can connect it in Settings → Models.",
    ].join("\n"));
  }));

  it.effect("offers both providers once both have a key", () => Effect.gen(function* () {
    yield* asUser(saveHarnessKey("user-1", "anthropic", "sk-ant-test-1234"));
    yield* asUser(saveHarnessKey("user-1", "openai", "sk-test-1234"));
    const connected = yield* asUser(connectedModels("user-1"));

    expect(connected.models.map((model) => model.modelId)).toEqual(["claude-opus-5-5", "claude-sonnet-5", "gpt-5.5", "gpt-6.1-terra"]);
    expect(connected.unavailable).toEqual([]);
  }));

  it.effect("offers the ChatGPT plan's own models, without the key catalog", () => Effect.gen(function* () {
    fakes.catalogDown = true;
    yield* connectPlan();
    vi.stubGlobal("fetch", async () => Response.json({ models: [
      { slug: "gpt-plan", display_name: "GPT Plan", visibility: "list" },
      { slug: "gpt-hidden", display_name: "Hidden", visibility: "hide" },
    ] }));
    const connected = yield* asUser(connectedModels("user-1"));

    expect(connected.models.map((model) => model.modelId)).toEqual(["gpt-plan"]);
    expect(connected.unavailable).toEqual(["Anthropic is not connected. The user can connect it in Settings → Models."]);
  }));

  it.effect("offers no GPT models while the ChatGPT plan is at its limit, and says why", () => Effect.gen(function* () {
    yield* asUser(saveHarnessKey("user-1", "anthropic", "sk-ant-test-1234"));
    yield* connectPlan({ limitReached: true });
    const connected = yield* asUser(connectedModels("user-1"));

    expect(connected.models.map((model) => model.provider)).toEqual(["anthropic", "anthropic"]);
    expect(connected.unavailable).toHaveLength(1);
    expect(connected.unavailable[0]).toMatch(/limit/i);
  }));
});

describe("resolveModelChoice", () => {
  it.effect("keeps the agent's own model when none is asked for", () => Effect.gen(function* () {
    expect(yield* asUser(resolveModelChoice("user-1", undefined))).toBeUndefined();
    expect(yield* asUser(resolveModelChoice("user-1", "  "))).toBeUndefined();
  }));

  it.effect("finds a connected model by its ID or by the name the user sees", () => Effect.gen(function* () {
    yield* asUser(saveHarnessKey("user-1", "anthropic", "sk-ant-test-1234"));
    yield* asUser(saveHarnessKey("user-1", "openai", "sk-test-1234"));
    const opus = { agentProvider: "anthropic", agentModel: "claude-opus-5-5" };

    expect(yield* asUser(resolveModelChoice("user-1", "claude-opus-5-5"))).toEqual(opus);
    expect(yield* asUser(resolveModelChoice("user-1", "Opus 5.5"))).toEqual(opus);
    expect(yield* asUser(resolveModelChoice("user-1", "GPT 5.5"))).toEqual({ agentProvider: "openai", agentModel: "gpt-5.5" });
  }));

  it.effect("refuses a model whose provider is not connected and lists what is", () => Effect.gen(function* () {
    yield* asUser(saveHarnessKey("user-1", "anthropic", "sk-ant-test-1234"));
    const refused = yield* Effect.flip(asUser(resolveModelChoice("user-1", "gpt-5.5")));

    expect(refused).toMatchObject({ code: "UNKNOWN_MODEL", status: 400 });
    expect((refused as Error).message).toBe([
      "\"gpt-5.5\" is not a model the user has connected.",
      "",
      "Connected models:",
      "- claude-opus-5-5 | Opus 5.5 | Anthropic",
      "- claude-sonnet-5 | Sonnet | Anthropic",
      "OpenAI is not connected. The user can connect it in Settings → Models.",
    ].join("\n"));
  }));

  it.effect("refuses a name that fits no connected model", () => Effect.gen(function* () {
    yield* asUser(saveHarnessKey("user-1", "anthropic", "sk-ant-test-1234"));
    const refused = yield* Effect.flip(asUser(resolveModelChoice("user-1", "claude")));

    expect(refused).toMatchObject({ code: "UNKNOWN_MODEL" });
  }));
});
