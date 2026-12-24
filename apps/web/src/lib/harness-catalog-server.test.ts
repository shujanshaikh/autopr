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

  it.effect("reads only the lists the connected providers need and survives one of them failing", () => Effect.gen(function* () {
    const none = answer({});
    expect(yield* modelCatalog([])).toMatchObject({ anthropic: { models: [] } });
    expect(none).toEqual([]);

    expect(Exit.isFailure(yield* Effect.exit(modelCatalog(["openrouter"])))).toBe(true);

    const boatOnly = answer({ boat });
    const partial = yield* modelCatalog(["anthropic", "openrouter"]);
    expect(partial.anthropic?.defaultModel).toBe("claude-opus-5-5");
    expect(partial.openrouter).toBeUndefined();
    expect(boatOnly.toSorted()).toEqual(["boat.dev", "models.dev"]);

    yield* TestClock.adjust("1 hour");
    const devOnly = answer({ modelsDev });
    expect((yield* modelCatalog(["openrouter"])).openrouter).toEqual({
      defaultModel: "lab/agent",
      utilityModel: undefined,
      models: [{ id: "lab/agent", label: "Agent", reasoningEfforts: [] }],
    });
    expect(devOnly).toEqual(["models.dev"]);
  }));
});
