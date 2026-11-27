import { describe, expect, it } from "vite-plus/test";

import { completedCiOutcome, defaultBuildingModel, MIN_SCORECARD_SAMPLES, scoreRole, type ScorecardRow } from "./modelScorecard";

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
  it("makes no recommendation until a model has enough runs", () => {
    const card = scoreRole("builder", rows(MIN_SCORECARD_SAMPLES - 1, { modelId: "fast" }), new Map());
    expect(card.recommended).toBeUndefined();
    expect(card.models[0]).toMatchObject({ modelId: "fast", samples: MIN_SCORECARD_SAMPLES - 1, eligible: false });
    expect(card.models[0]?.score).toBeUndefined();
  });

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

  it("does not count a loop that needed too many fix turns as converged", () => {
    const loop = rows(5, { modelId: "m", ciFix: { pullRequestNumber: 7, headSha: "failing", startedAt: 1 }, threadId: "pr-thread" });
    const card = scoreRole("builder", loop, new Map([["pr-thread", "green"]]));
    expect(card.models[0]).toMatchObject({ fixLoops: 1, convergedFixLoops: 0 });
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

describe("completedCiOutcome", () => {
  it("records only finished check runs", () => {
    expect(completedCiOutcome(7, { headSha: "abc", total: 3, failed: 0, pending: 1, truncated: false }, 1)).toBeUndefined();
    expect(completedCiOutcome(7, { headSha: "abc", total: 0, failed: 0, pending: 0, truncated: false }, 1)).toBeUndefined();
    expect(completedCiOutcome(7, { headSha: "abc", total: 3, failed: 1, pending: 0, truncated: false }, 1)).toEqual({ number: 7, headSha: "abc", green: false, observedAt: 1 });
    expect(completedCiOutcome(7, { headSha: "abc", total: 3, failed: 0, pending: 0, truncated: false }, 1)?.green).toBe(true);
    expect(completedCiOutcome(7, { headSha: "abc", total: 3, failed: 0, pending: 0, truncated: true }, 1)).toBeUndefined();
  });
});

describe("defaultBuildingModel", () => {
  const configured = { provider: "openai-codex", modelId: "gpt-5.5", reasoningEffort: "high" } as const;
  const recommended = { provider: "xai", modelId: "grok-4.3" } as const;

  it("uses the recommendation only when Auto is on and one exists", () => {
    expect(defaultBuildingModel({ model: configured, autoModel: true }, recommended)).toEqual(recommended);
    expect(defaultBuildingModel({ model: configured, autoModel: true }, undefined)).toEqual(configured);
    expect(defaultBuildingModel({ model: configured }, recommended)).toEqual(configured);
    expect(defaultBuildingModel(undefined, recommended)).toBeUndefined();
  });
});
