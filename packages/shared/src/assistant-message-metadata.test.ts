import { describe, expect, it } from "vite-plus/test";

import {
  formatRunCost,
  getAssistantRunCost,
  getAssistantRunUsage,
  latestContextUsage,
  readAssistantRunMetadata,
  modelCostTotals,
  threadModelCost,
} from "./assistant-message-metadata";

const turn = (usage: object) => ({ role: "assistant", metadata: { usage } });

describe("threadModelCost", () => {
  it("adds up the thread's turns and counts the ones without a price", () => {
    expect(threadModelCost(
      modelCostTotals([
        { role: "user" },
        turn({ inputTokens: 100, cost: { total: 0.25 } }),
        turn({ inputTokens: 100 }),
      ]),
      modelCostTotals([turn({ inputTokens: 100, cost: { total: 0.5 } })]),
    )).toEqual({ total: 0.75, unpricedTurns: 1 });
  });

  it("is zero before the first turn reports usage and unknown when no turn has a price", () => {
    expect(threadModelCost(modelCostTotals([]))).toEqual({ total: 0, unpricedTurns: 0 });
    expect(threadModelCost(modelCostTotals([{ role: "user" }, { role: "assistant" }]))).toEqual({ total: 0, unpricedTurns: 0 });
    expect(threadModelCost(modelCostTotals([turn({ inputTokens: 100 })]))).toBeUndefined();
  });
});

describe("latestContextUsage", () => {
  const reply = (contextUsage?: object) => ({ role: "assistant", metadata: { usage: { totalTokens: 900_000 }, contextUsage } });

  it("reads the newest reply that measured its context, not the tokens the turn was billed for", () => {
    expect(latestContextUsage([
      reply({ totalTokens: 40_000, limit: 200_000 }),
      reply({ totalTokens: 60_000, limit: 183_616 }),
      reply({ totalTokens: 0, limit: 200_000 }),
      { role: "user" },
      reply(),
    ])).toEqual({ tokens: 60_000, limit: 183_616 });
  });

  it("has no limit for replies saved before it was recorded, and nothing before the first reply", () => {
    expect(latestContextUsage([reply({ totalTokens: 7 })])).toEqual({ tokens: 7, limit: undefined });
    expect(latestContextUsage([{ role: "user" }, reply()])).toBeUndefined();
  });
});

describe("formatRunCost", () => {
  it("shows cents, and that a tiny cost is not free", () => {
    expect([0, 0.001, 0.005, 1.234].map(formatRunCost)).toEqual(["$0.00", "<$0.01", "$0.01", "$1.23"]);
  });
});

describe("reading stored metadata", () => {
  it("keeps finite numbers, drops the rest, and falls back to the context usage", () => {
    expect(getAssistantRunUsage({ usage: { inputTokens: 10, outputTokens: "5", totalTokens: Number.NaN } })).toEqual({
      inputTokens: 10,
      outputTokens: 0,
      totalTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(getAssistantRunUsage({ usage: { cost: { total: 1 } }, contextUsage: { totalTokens: 7 } })?.totalTokens).toBe(7);
    expect(getAssistantRunCost({ usage: { inputTokens: 1, cost: "free" }, contextUsage: { cost: { total: 0.5 } } })?.total).toBe(0.5);
  });

  it("ignores metadata whose usage, context usage, or run is not an object", () => {
    expect(getAssistantRunUsage({ usage: "x", contextUsage: { inputTokens: 1 } })).toBeNull();
    expect(getAssistantRunUsage({ usage: null })).toBeNull();
    expect(getAssistantRunCost({ usage: { cost: { total: 1 } }, run: [] })).toBeNull();
    expect(getAssistantRunUsage("usage")).toBeNull();
    expect(readAssistantRunMetadata({ run: null })).toBeNull();
  });

  it("works out the run duration from its start and end", () => {
    expect(readAssistantRunMetadata({ run: { startedAt: 1_000, completedAt: 4_400 } })).toEqual({
      startedAt: 1_000,
      completedAt: 4_400,
      durationSeconds: 3,
    });
    expect(readAssistantRunMetadata({ run: { startedAt: "soon" } })).toBeNull();
  });
});
