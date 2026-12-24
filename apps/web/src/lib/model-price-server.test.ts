import { it } from "@effect/vitest";
import type { LanguageModelUsage } from "ai";
import { Effect } from "effect";
import { afterEach, describe, expect, vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { modelListing, stepCost } from "./model-price-server";

const usage = (input: { fresh: number; read?: number; write?: number }, output: number, raw?: LanguageModelUsage["raw"]) => ({
  inputTokens: input.fresh + (input.read ?? 0) + (input.write ?? 0),
  inputTokenDetails: { noCacheTokens: input.fresh, cacheReadTokens: input.read, cacheWriteTokens: input.write },
  outputTokens: output,
  raw,
}) as LanguageModelUsage;

const neon = { input: 3, output: 15, cache_read: 0.15 };
const opus = { input: 4, output: 20, cache_read: 0.2, cache_write: 5 };

describe("stepCost", () => {
  it("bills fresh, cached and written input and the output at their own rates", () => {
    expect(stepCost(opus, usage({ fresh: 1_000_000, read: 1_000_000, write: 1_000_000 }, 1_000_000))).toBeCloseTo(29.2, 8);
  });

  it("bills an hour-long cache write at twice the input rate", () => {
    expect(stepCost(opus, usage({ fresh: 0, write: 1_000_000 }, 0, { cache_creation: { ephemeral_1h_input_tokens: 400_000 } }))).toBeCloseTo(6.2, 8);
  });

  it("bills the whole step at the long-context rates once its input passes the limit", () => {
    const tiered = { input: 1, output: 5, tiers: [{ input: 2, output: 10, tier: { type: "context" as const, size: 100_000 } }] };
    expect(stepCost(tiered, usage({ fresh: 100_000 }, 1_000))).toBeCloseTo(0.105, 8);
    expect(stepCost(tiered, usage({ fresh: 100_001 }, 1_000))).toBeCloseTo(0.210002, 8);
  });
});

describe("modelListing", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.effect("has no price when the list cannot be read, then reads a listed model's price and input limit", () => Effect.gen(function* () {
    vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
    expect(yield* modelListing("anthropic", "claude-opus-5-5")).toEqual({ readsImages: true });

    vi.stubGlobal("fetch", async () => Response.json({ anthropic: { models: { "claude-opus-5-5": { cost: opus, limit: { context: 1_000_000, output: 128_000 } }, "claude-split": { limit: { context: 400_000, input: 272_000 }, modalities: { input: ["text"], output: ["text"] } } } }, google: { models: { "gemini-4-neon": { cost: neon, limit: { context: 1_048_576, output: 65_536 } } } } }));
    expect(yield* modelListing("anthropic", "claude-opus-5-5")).toEqual({ price: opus, inputLimit: 1_000_000, readsImages: true });
    expect(yield* modelListing("anthropic", "claude-split")).toEqual({ inputLimit: 272_000, readsImages: false });
    expect(yield* modelListing("anthropic", "claude-unlisted")).toEqual({ readsImages: true });
    expect(yield* modelListing("openai", "gpt-6.2-sol")).toEqual({ readsImages: true });
    expect(yield* modelListing("google", "gemini-4-neon")).toEqual({ price: neon, inputLimit: 1_048_576, readsImages: true });
  }));
});
