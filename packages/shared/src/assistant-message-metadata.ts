// Reads the usage and run metadata the agent task stores on assistant messages,
// and formats it (and demo recordings) the same way on web and mobile.
import { Effect, Option, Predicate, Schema } from "effect";

import type { DemoRecordingMetadata } from "./agent-contract";

/** A stored number that reads as absent unless it is finite. */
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

/**
 * The usage and run metadata the agent task stores on an assistant message.
 * Unreadable numbers decode as absent; a `usage`, `contextUsage` or `run` that
 * is not an object makes the whole metadata unreadable.
 */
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
  if (!Number.isFinite(value) || value <= 0) {
    return "$0.0000";
  }

  if (value < 0.0001) {
    return "<$0.0001";
  }

  if (value < 1) {
    return `$${value.toFixed(4)}`;
  }

  if (value < 10) {
    return `$${value.toFixed(3)}`;
  }

  return `$${value.toFixed(2)}`;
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

function cleanRecordingText(value: string | undefined): string | undefined {
  const text = value?.replace(/\s+/g, " ").trim();
  return text ? text : undefined;
}

function titleFromRecordingFileName(fileName: string | undefined): string | undefined {
  const baseName = fileName?.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") ?? "";
  const words = baseName.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();

  if (!words || /^[a-f0-9]{8,}$/i.test(words.replace(/\s+/g, ""))) {
    return undefined;
  }

  return words.replace(/\b([a-z])/g, (letter) => letter.toUpperCase());
}

export function recordingDisplayTitle(recording: Pick<DemoRecordingMetadata, "title" | "fileName">) {
  return (
    cleanRecordingText(recording.title) ??
    titleFromRecordingFileName(recording.fileName) ??
    "Demo Walkthrough"
  );
}

export function formatRecordingDuration(seconds: number) {
  const roundedSeconds = Math.max(1, Math.round(seconds));
  const minutes = Math.floor(roundedSeconds / 60);
  const remainingSeconds = roundedSeconds % 60;

  if (minutes === 0) {
    return `${remainingSeconds}s`;
  }

  return `${minutes}:${String(remainingSeconds).padStart(2, "0")}`;
}
