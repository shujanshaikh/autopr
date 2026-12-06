import { describe, expect, it } from "vite-plus/test";

import { scoreRole, type ScorecardRow } from "./modelScorecard";

function rows(count: number, row: Partial<ScorecardRow> & Pick<ScorecardRow, "modelId">): ScorecardRow[] {
  return Array.from({ length: count }, (_, index) => ({
    role: "builder",
    provider: "openai-codex",
    durationMs: 10_000,
    modelCalls: 10,
    inputTokens: 9_000,
    outputTokens: 1_000,
    fileReads: 4,
    fileEdits: 2,
    toolErrors: 0,
    threadId: `${row.modelId}-thread-${index}`,
    ...row,
  }));
}

describe("scoreRole", () => {
  it("prefers the faster, leaner model when the other signals tie", () => {
    const card = scoreRole("planner", [
      ...rows(5, { role: "planner", modelId: "slow", durationMs: 40_000 }),
      ...rows(5, { role: "planner", modelId: "fast", durationMs: 8_000, inputTokens: 4_000 }),
      ...rows(9, { modelId: "builder-only" }),
    ], new Map());
    expect(card.recommended).toEqual({ provider: "openai-codex", modelId: "fast" });
    expect(card.models.map((model) => model.modelId)).toEqual(["fast", "slow"]);
    expect(card.models[0]).toMatchObject({ medianDurationMs: 8_000, tokensPerCall: 500, readsPerEdit: 2 });
  });

  it("lets converging review-fix loops outweigh raw speed for builders", () => {
    const fast = rows(5, { modelId: "fast", durationMs: 5_000, ciFix: { pullRequestNumber: 7, headSha: "failing", startedAt: 1 } });
    const steady = rows(5, { modelId: "steady", durationMs: 15_000, ciFix: { pullRequestNumber: 7, headSha: "failing", startedAt: 1 } });
    const outcomes = new Map([
      ...fast.map((row) => [row.threadId, "not_green"] as const),
      ...steady.map((row) => [row.threadId, "green"] as const),
    ]);
    const card = scoreRole("builder", [...fast, ...steady], outcomes);
    expect(card.recommended?.modelId).toBe("steady");
    expect(card.models.find((model) => model.modelId === "steady")).toMatchObject({ fixLoops: 5, convergedFixLoops: 5 });
    expect(card.models.find((model) => model.modelId === "fast")).toMatchObject({ fixLoops: 5, convergedFixLoops: 0 });
  });
});

describe("fix loop attribution", () => {
  it("leaves a loop that mixed models out of every model's convergence", () => {
    const first = rows(5, { modelId: "a", ciFix: { pullRequestNumber: 7, headSha: "failing", startedAt: 1 }, threadId: "a-only" });
    const card = scoreRole("builder", [
      ...first,
      ...rows(2, { modelId: "a", ciFix: { pullRequestNumber: 7, headSha: "failing", startedAt: 1 }, threadId: "shared" }),
      ...rows(5, { modelId: "b" }),
      ...rows(2, { modelId: "b", ciFix: { pullRequestNumber: 7, headSha: "failing", startedAt: 1 }, threadId: "shared" }),
    ], new Map([["a-only", "not_green"], ["shared", "green"]]));
    expect(card.models.find((model) => model.modelId === "a")).toMatchObject({ fixLoops: 1, convergedFixLoops: 0 });
    expect(card.models.find((model) => model.modelId === "b")).toMatchObject({ fixLoops: 0, convergedFixLoops: 0 });
  });
});
