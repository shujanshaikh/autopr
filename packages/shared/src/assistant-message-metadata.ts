import { Predicate } from "effect";

type StoredRecord = { readonly [key: string]: unknown };

type StoredNumbers<K extends string> = { [P in K]?: number };

const TOKEN_USAGE_KEYS = ["inputTokens", "outputTokens", "totalTokens", "cachedInputTokens", "cacheWriteTokens"] as const;
const TOKEN_COST_KEYS = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;
const RUN_KEYS = ["startedAt", "completedAt", "durationSeconds"] as const;

type StoredTokenCost = StoredNumbers<(typeof TOKEN_COST_KEYS)[number]>;
type StoredTokenUsage = StoredNumbers<(typeof TOKEN_USAGE_KEYS)[number]> & { cost?: StoredTokenCost };
type StoredRun = StoredNumbers<(typeof RUN_KEYS)[number]>;

type StoredMetadata = { usage?: StoredTokenUsage; contextUsage?: StoredTokenUsage; contextLimit?: number; run?: StoredRun };

function storedNumbers<K extends string>(value: StoredRecord, keys: readonly K[]): StoredNumbers<K> {
  const numbers: StoredNumbers<K> = {};
  for (const key of keys) {
    const field = value[key];
    if (Predicate.isNumber(field) && Number.isFinite(field)) numbers[key] = field;
  }
  return numbers;
}

function storedTokenUsage(value: StoredRecord): StoredTokenUsage {
  const usage: StoredTokenUsage = storedNumbers(value, TOKEN_USAGE_KEYS);
  if (Predicate.isObject(value.cost)) usage.cost = storedNumbers(value.cost, TOKEN_COST_KEYS);
  return usage;
}

const isOptionalRecord = (value: unknown): value is StoredRecord | undefined =>
  value === undefined || Predicate.isObject(value);

function decodeMetadata(metadata: unknown): StoredMetadata | undefined {
  if (!Predicate.isObject(metadata)) return undefined;
  const { usage, contextUsage, run } = metadata;
  if (!isOptionalRecord(usage) || !isOptionalRecord(contextUsage) || !isOptionalRecord(run)) return undefined;
  return {
    usage: usage && storedTokenUsage(usage),
    contextUsage: contextUsage && storedTokenUsage(contextUsage),
    contextLimit: contextUsage && storedNumbers(contextUsage, ["limit"]).limit,
    run: run && storedNumbers(run, RUN_KEYS),
  };
}

export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
};

export type TokenCost = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
};

export type AssistantRunMetadata = {
  startedAt?: number;
  completedAt?: number;
  durationSeconds?: number;
};

const hasAny = (value: object) => Object.values(value).some((field) => typeof field === "number");

function readTokenUsage(usage: StoredTokenUsage | undefined): TokenUsage | null {
  const { cost: _cost, ...tokens } = usage ?? {};
  if (!hasAny(tokens)) return null;
  return {
    inputTokens: tokens.inputTokens ?? 0,
    outputTokens: tokens.outputTokens ?? 0,
    totalTokens: tokens.totalTokens ?? 0,
    cachedInputTokens: tokens.cachedInputTokens ?? 0,
    cacheWriteTokens: tokens.cacheWriteTokens ?? 0,
  };
}

function readTokenCost(cost: StoredTokenCost | undefined): TokenCost | null {
  if (!cost || !hasAny(cost)) return null;
  return {
    input: cost.input ?? 0,
    output: cost.output ?? 0,
    cacheRead: cost.cacheRead ?? 0,
    cacheWrite: cost.cacheWrite ?? 0,
    total: cost.total ?? 0,
  };
}

export function getAssistantRunUsage(metadata: unknown): TokenUsage | null {
  const value = decodeMetadata(metadata);
  return value ? readTokenUsage(value.usage) ?? readTokenUsage(value.contextUsage) : null;
}

export function getAssistantRunCost(metadata: unknown): TokenCost | null {
  const value = decodeMetadata(metadata);
  return value ? readTokenCost(value.usage?.cost) ?? readTokenCost(value.contextUsage?.cost) : null;
}

export type ContextUsage = { tokens: number; limit?: number };

export function latestContextUsage(messages: ReadonlyArray<{ role: string; metadata?: unknown }>): ContextUsage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    const value = decodeMetadata(message.metadata);
    const tokens = value?.contextUsage?.totalTokens;
    if (tokens) return { tokens, limit: value.contextLimit };
  }
  return undefined;
}

export type ModelCostTotals = { total: number; pricedTurns: number; unpricedTurns: number };

export function modelCostTotals(messages: ReadonlyArray<{ role: string; metadata?: unknown }>): ModelCostTotals {
  const totals = { total: 0, pricedTurns: 0, unpricedTurns: 0 };
  for (const { role, metadata } of messages) {
    if (role !== "assistant") continue;
    const cost = getAssistantRunCost(metadata);
    if (cost) {
      totals.total += cost.total;
      totals.pricedTurns += 1;
    } else if (getAssistantRunUsage(metadata)) {
      totals.unpricedTurns += 1;
    }
  }
  return totals;
}

export function threadModelCost(...parts: readonly ModelCostTotals[]) {
  const sum = (key: keyof ModelCostTotals) => parts.reduce((value, part) => value + part[key], 0);
  const unpricedTurns = sum("unpricedTurns");
  return sum("pricedTurns") === 0 && unpricedTurns > 0 ? undefined : { total: sum("total"), unpricedTurns };
}

export function readAssistantRunMetadata(metadata: unknown): AssistantRunMetadata | null {
  const run = decodeMetadata(metadata)?.run;
  if (!run) return null;
  const { startedAt, completedAt } = run;
  const durationSeconds =
    run.durationSeconds ??
    (startedAt !== undefined && completedAt !== undefined
      ? Math.max(0, Math.round((completedAt - startedAt) / 1000))
      : undefined);
  if (startedAt === undefined && completedAt === undefined && durationSeconds === undefined) return null;
  return { startedAt, completedAt, durationSeconds };
}

export function withAssistantRunMetadata(
  metadata: unknown,
  run: Required<AssistantRunMetadata>,
) {
  return {
    ...(Predicate.isObject(metadata) ? metadata : {}),
    run,
  };
}

export function contextTokensFromUsage(usage: TokenUsage) {
  return usage.totalTokens > 0 ? usage.totalTokens : usage.inputTokens + usage.outputTokens;
}

export function formatTokens(value: number) {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  }

  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}K`;
  }

  return `${value}`;
}

export function formatRunCost(value: number) {
  return value > 0 && value < 0.005 ? "<$0.01" : `$${value.toFixed(2)}`;
}

export function formatRunDuration(totalSeconds: number) {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;

  if (minutes === 0) {
    return `${remainingSeconds}s`;
  }

  if (remainingSeconds === 0) {
    return `${minutes}m`;
  }

  return `${minutes}m ${remainingSeconds}s`;
}
