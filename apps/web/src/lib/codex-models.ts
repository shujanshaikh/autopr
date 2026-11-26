import { getCodexModel } from "@autopr/backend/convex/lib/codexModels";

export type CodexModelId = string;

type CodexTokenUsage = {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
};

export type CodexUsageCost = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
};

export function emptyCodexUsageCost(): CodexUsageCost {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
  };
}

export function addCodexUsageCosts(
  total: CodexUsageCost,
  cost: CodexUsageCost,
): CodexUsageCost {
  return {
    input: total.input + cost.input,
    output: total.output + cost.output,
    cacheRead: total.cacheRead + cost.cacheRead,
    cacheWrite: total.cacheWrite + cost.cacheWrite,
    total: total.total + cost.total,
  };
}

export function calculateCodexUsageCost(
  modelId: string | undefined,
  usage: CodexTokenUsage,
): CodexUsageCost {
  const cost = getCodexModel(modelId)?.cost;
  if (!cost) {
    return emptyCodexUsageCost();
  }

  const cachedInputTokens = Math.max(0, Math.min(usage.inputTokens, usage.cachedInputTokens));
  const uncachedInputTokens = Math.max(0, usage.inputTokens - cachedInputTokens);
  const input = (cost.input / 1_000_000) * uncachedInputTokens;
  const output = (cost.output / 1_000_000) * usage.outputTokens;
  const cacheRead = (cost.cacheRead / 1_000_000) * cachedInputTokens;
  const cacheWrite = (cost.cacheWrite / 1_000_000) * usage.cacheWriteTokens;

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
  };
}
