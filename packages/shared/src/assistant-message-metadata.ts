import { Effect, Option, Predicate, Schema } from "effect";

const StoredNumber = Schema.optionalKey(Schema.Finite).pipe(Schema.catchDecoding(() => Effect.succeedNone));

const StoredTokenCost = Schema.Struct({
  input: StoredNumber,
  output: StoredNumber,
  cacheRead: StoredNumber,
  cacheWrite: StoredNumber,
  total: StoredNumber,
});

const StoredTokenUsage = Schema.Struct({
  inputTokens: StoredNumber,
  outputTokens: StoredNumber,
  totalTokens: StoredNumber,
  cachedInputTokens: StoredNumber,
  cacheWriteTokens: StoredNumber,
  cost: Schema.optionalKey(StoredTokenCost).pipe(Schema.catchDecoding(() => Effect.succeedNone)),
});

export const AssistantMessageMetadata = Schema.Struct({
  usage: Schema.optional(StoredTokenUsage),
  contextUsage: Schema.optional(StoredTokenUsage),
  run: Schema.optional(
    Schema.Struct({
      startedAt: StoredNumber,
      completedAt: StoredNumber,
      durationSeconds: StoredNumber,
    }),
  ),
});

export type AssistantMessageMetadata = typeof AssistantMessageMetadata.Type;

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

const decodeMetadata = Schema.decodeUnknownOption(AssistantMessageMetadata);

const hasAny = (value: object) => Object.values(value).some((field) => typeof field === "number");

function readTokenUsage(usage: typeof StoredTokenUsage.Type | undefined): TokenUsage | null {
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

function readTokenCost(cost: typeof StoredTokenCost.Type | undefined): TokenCost | null {
  if (!cost || !hasAny(cost)) return null;
  return {
    input: cost.input ?? 0,
    output: cost.output ?? 0,
    cacheRead: cost.cacheRead ?? 0,
    cacheWrite: cost.cacheWrite ?? 0,
    total: cost.total ?? 0,
  };
}

export function getAssistantContextUsage(metadata: unknown): TokenUsage | null {
  return decodeMetadata(metadata).pipe(
    Option.flatMapNullishOr((value) => readTokenUsage(value.contextUsage) ?? readTokenUsage(value.usage)),
    Option.getOrNull,
  );
}

export function getAssistantRunUsage(metadata: unknown): TokenUsage | null {
  return decodeMetadata(metadata).pipe(
    Option.flatMapNullishOr((value) => readTokenUsage(value.usage) ?? readTokenUsage(value.contextUsage)),
    Option.getOrNull,
  );
}

export function getAssistantRunCost(metadata: unknown): TokenCost | null {
  return decodeMetadata(metadata).pipe(
    Option.flatMapNullishOr((value) => readTokenCost(value.usage?.cost) ?? readTokenCost(value.contextUsage?.cost)),
    Option.getOrNull,
  );
}

export function threadModelCost(messages: ReadonlyArray<{ role: string; metadata?: unknown }>) {
  let total = 0;
  let pricedTurns = 0;
  let unpricedTurns = 0;
  for (const { role, metadata } of messages) {
    if (role !== "assistant") continue;
    const cost = getAssistantRunCost(metadata);
    if (cost) {
      total += cost.total;
      pricedTurns += 1;
    } else if (getAssistantRunUsage(metadata)) {
      unpricedTurns += 1;
    }
  }
  return pricedTurns === 0 && unpricedTurns > 0 ? undefined : { total, unpricedTurns };
}

export function readAssistantRunMetadata(metadata: unknown): AssistantRunMetadata | null {
  return decodeMetadata(metadata).pipe(
    Option.flatMapNullishOr(({ run }) => {
      if (!run) return null;
      const { startedAt, completedAt } = run;
      const durationSeconds =
        run.durationSeconds ??
        (startedAt !== undefined && completedAt !== undefined
          ? Math.max(0, Math.round((completedAt - startedAt) / 1000))
          : undefined);
      if (startedAt === undefined && completedAt === undefined && durationSeconds === undefined) return null;
      return { startedAt, completedAt, durationSeconds };
    }),
    Option.getOrNull,
  );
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
    return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}k`;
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
