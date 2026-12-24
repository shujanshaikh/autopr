import "@tanstack/react-start/server-only";

import { AGENT_PROVIDERS, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import type { LanguageModelUsage } from "ai";
import { Clock, Effect, Option, Schema } from "effect";

const PRICES_URL = "https://models.dev/api.json";
const PRICES_TTL_MS = 60 * 60_000;

const Rates = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cache_read: Schema.optionalKey(Schema.Finite),
  cache_write: Schema.optionalKey(Schema.Finite),
});

const ModelPrice = Schema.Struct({
  ...Rates.fields,
  tiers: Schema.optionalKey(Schema.Array(Schema.Struct({
    ...Rates.fields,
    tier: Schema.Struct({ type: Schema.Literal("context"), size: Schema.Finite }),
  }))),
});

export type ModelPrice = typeof ModelPrice.Type;

type Prices = Partial<Record<AgentProvider, { readonly models?: Readonly<Record<string, { readonly cost?: unknown; readonly limit?: unknown }>> }>>;

const decodePrice = Schema.decodeUnknownOption(ModelPrice);
const decodeLimit = Schema.decodeUnknownOption(Schema.Struct({ context: Schema.Finite, input: Schema.optionalKey(Schema.Finite) }));

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

export function stepCost(price: ModelPrice, usage: LanguageModelUsage) {
  const input = usage.inputTokens ?? 0;
  const cacheRead = usage.inputTokenDetails?.cacheReadTokens ?? 0;
  const cacheWrite = usage.inputTokenDetails?.cacheWriteTokens ?? 0;
  const fresh = usage.inputTokenDetails?.noCacheTokens ?? Math.max(0, input - cacheRead - cacheWrite);
  const hourLong = field(field(usage.raw, "cache_creation"), "ephemeral_1h_input_tokens");
  const hourWrite = typeof hourLong === "number" ? Math.min(hourLong, cacheWrite) : 0;
  const rates = price.tiers?.filter(({ tier }) => input > tier.size).sort((left, right) => right.tier.size - left.tier.size)[0] ?? price;
  return (
    fresh * rates.input
    + cacheRead * (rates.cache_read ?? rates.input)
    + (cacheWrite - hourWrite) * (rates.cache_write ?? rates.input)
    + hourWrite * rates.input * 2
    + (usage.outputTokens ?? 0) * rates.output
  ) / 1_000_000;
}

let cached: { prices: Prices; fetchedAt: number } | undefined;

const loadPrices = Effect.gen(function* () {
  const now = yield* Clock.currentTimeMillis;
  if (cached && now - cached.fetchedAt < PRICES_TTL_MS) return cached.prices;
  const prices = yield* Effect.tryPromise(async (signal) => {
    const response = await fetch(PRICES_URL, { signal, headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`The model price list answered ${response.status}.`);
    const listed = await response.json() as Prices;
    return Object.fromEntries(AGENT_PROVIDERS.map((provider) => [provider, listed[provider]])) as Prices;
  }).pipe(Effect.timeout("10 seconds"));
  cached = { prices, fetchedAt: now };
  return prices;
});

export const modelListing = Effect.fn("modelListing")(function* (provider: AgentProvider, modelId: string) {
  const prices = yield* loadPrices.pipe(
    Effect.catch((error) => Effect.as(Effect.logWarning("Could not load model prices", error), cached?.prices)),
  );
  const listed = prices?.[provider]?.models?.[modelId];
  return {
    price: Option.getOrUndefined(decodePrice(listed?.cost)),
    inputLimit: Option.getOrUndefined(Option.map(decodeLimit(listed?.limit), ({ context, input }) => input ?? context)),
  };
});
