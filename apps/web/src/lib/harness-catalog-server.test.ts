import { it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { modelCatalog } from "./harness-catalog-server";

const boat = { "claude-code": { default: "claude-opus-5-5", models: [{ id: "claude-opus-5-5", label: "Opus 5.5", credentialIds: ["anthropic-api-key"] }] } };
const modelsDev = { openrouter: { models: { "lab/agent": {
  id: "lab/agent", name: "Agent", tool_call: true, modalities: { input: ["text"], output: ["text"] }, limit: { context: 200_000 },
} } } };

function answer(lists: { boat?: unknown; modelsDev?: unknown }) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(new URL(url).hostname);
    const list = url.includes("models.dev") ? lists.modelsDev : lists.boat;
    return list ? Response.json(list) : new Response("down", { status: 503 });
  });
  return asked;
}

describe("modelCatalog", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.effect("lists the model IDs typed for a custom endpoint, even with every list down", () => Effect.gen(function* () {
    const asked = answer({});
    const typed = { custom: { address: "https://llm.example.com/v1", models: "big-model, small-model ,big-model" } };
    const custom = {
      defaultModel: "big-model",
      models: [{ id: "big-model", label: "big-model", reasoningEfforts: [] }, { id: "small-model", label: "small-model", reasoningEfforts: [] }],
    };
    expect((yield* modelCatalog(["custom"], typed)).custom).toEqual(custom);
    expect(asked).toEqual([]);
    expect((yield* modelCatalog(["custom", "anthropic"], typed)).custom).toEqual(custom);
  }));

  it.effect("reads only the lists the connected providers need and survives one of them failing", () => Effect.gen(function* () {
    const none = answer({});
    expect(yield* modelCatalog([], undefined)).toMatchObject({ anthropic: { models: [] } });
    expect(none).toEqual([]);

    expect(Exit.isFailure(yield* Effect.exit(modelCatalog(["openrouter"], undefined)))).toBe(true);

    const boatOnly = answer({ boat });
    const partial = yield* modelCatalog(["anthropic", "openrouter"], undefined);
    expect(partial.anthropic?.defaultModel).toBe("claude-opus-5-5");
    expect(partial.openrouter).toBeUndefined();
    expect(boatOnly.toSorted()).toEqual(["boat.dev", "models.dev"]);

    yield* TestClock.adjust("1 hour");
    const devOnly = answer({ modelsDev });
    expect((yield* modelCatalog(["openrouter"], undefined)).openrouter).toEqual({
      defaultModel: "lab/agent",
      utilityModel: undefined,
      models: [{ id: "lab/agent", label: "Agent", reasoningEfforts: [] }],
    });
    expect(devOnly).toEqual(["models.dev"]);
  }));
});
