import { it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { modelApi, modelsDevEntry, parseModelsDev } from "./models-dev-server";

const model = (id: string, released: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id.toUpperCase(),
  release_date: released,
  tool_call: true,
  modalities: { input: ["text"], output: ["text"] },
  limit: { context: 200_000, output: 8_000 },
  ...extra,
});
const listOf = (...models: ReturnType<typeof model>[]) => Object.fromEntries(models.map((entry) => [entry.id, entry]));

describe("parseModelsDev", () => {
  it("keeps only models that can run a thread", () => {
    const { models } = parseModelsDev({ id: "gateway" }, {
      ...listOf(
        model("acme/agent", "2026-01-01"),
        model("acme/retired", "2026-01-02", { status: "deprecated" }),
        model("acme/no-tools", "2026-01-03", { tool_call: false }),
        model("acme/draws", "2026-01-04", { modalities: { input: ["text"], output: ["image"] } }),
        model("acme/tiny", "2026-01-05", { limit: { context: 8_000, output: 1_000 } }),
        model("~acme/latest", "2026-01-06"),
      ),
      broken: { id: "broken" },
    });
    expect(models.map(({ id }) => id)).toEqual(["acme/agent"]);
  });

  it("leaves out the models a provider keeps for its own apps", () => {
    const { models } = parseModelsDev({ id: "gateway", skip: /-free$/ }, listOf(model("agent", "2026-01-01"), model("agent-free", "2026-01-02")));
    expect(models.map(({ id }) => id)).toEqual(["agent"]);
  });

  it("starts with each lab's newest model, well-known labs first", () => {
    const { models } = parseModelsDev({ id: "gateway" }, listOf(
      model("acme/new", "2026-12-01"),
      model("openai/old", "2025-01-01"),
      model("x-ai/grok", "2026-03-01"),
      model("openai/new", "2026-02-01"),
      model("claude", "2026-01-01", { canonical_model_id: "anthropic/claude" }),
    ));
    expect(models.map(({ id }) => id)).toEqual(["claude", "openai/new", "x-ai/grok", "acme/new", "openai/old"]);
  });

  it("offers the reasoning levels Autopr knows, without naming a default", () => {
    const { models } = parseModelsDev({ id: "lab" }, listOf(
      model("thinks", "2026-01-02", { reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["minimal", "low", "max", null] }] }),
      model("answers", "2026-01-01"),
    ));
    expect(models).toEqual([
      { id: "thinks", label: "THINKS", reasoningEfforts: ["low", "max"] },
      { id: "answers", label: "ANSWERS", reasoningEfforts: [] },
    ]);
  });

  it("falls back to the first model when the chosen default has left the list", () => {
    const listed = listOf(model("lab/one", "2026-01-02"), model("lab/two", "2026-01-01"));
    expect(parseModelsDev({ id: "lab", defaultModel: "lab/two", utilityModel: "lab/one" }, listed)).toMatchObject({ defaultModel: "lab/two", utilityModel: "lab/one" });
    expect(parseModelsDev({ id: "lab", defaultModel: "gone", utilityModel: "gone" }, listed)).toMatchObject({ defaultModel: "lab/one", utilityModel: undefined });
    expect(parseModelsDev({ id: "lab" }, undefined)).toEqual({ models: [] });
  });
});

describe("modelsDevEntry", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.effect("keeps answering from the last list when a refresh fails", () => Effect.gen(function* () {
    vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
    expect(Exit.isFailure(yield* Effect.exit(modelsDevEntry("anthropic", "claude")))).toBe(true);

    vi.stubGlobal("fetch", async () => Response.json({ anthropic: { models: { claude: { id: "claude" } } } }));
    expect(yield* modelsDevEntry("anthropic", "claude")).toEqual({ id: "claude" });

    vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
    yield* TestClock.adjust("2 hours");
    expect(yield* modelsDevEntry("anthropic", "claude")).toEqual({ id: "claude" });
    expect(yield* modelsDevEntry("openai", "gpt")).toBeUndefined();
  }));
});

describe("modelApi", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.effect("reads which API a model needs, only for providers that mix them", () => Effect.gen(function* () {
    yield* TestClock.adjust("1 day");
    vi.stubGlobal("fetch", async () => Response.json({ opencode: { models: {
      claude: { provider: { npm: "@ai-sdk/anthropic", api: "https://elsewhere.example" } },
      gpt: { provider: { npm: "@ai-sdk/openai" } },
      gemini: { provider: { npm: "@ai-sdk/google" } },
      deepseek: { provider: { npm: "@ai-sdk/azure", shape: "completions" } },
      glm: {},
    } } }));
    const apis = yield* Effect.all(["claude", "gpt", "gemini", "deepseek", "glm", "unlisted"].map((id) => modelApi("opencode", id)));
    expect(apis).toEqual(["anthropic", "responses", "google", "chat", "chat", "chat"]);
    expect(yield* modelApi("openrouter", "claude")).toBeUndefined();
  }));
});
