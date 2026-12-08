import { describe, expect, it } from "vite-plus/test";

import { formatRunCost, threadModelCost } from "./assistant-message-metadata";

const turn = (usage: object) => ({ role: "assistant", metadata: { usage } });

describe("threadModelCost", () => {
  it("adds up the thread's turns and counts the ones without a price", () => {
    expect(threadModelCost([
      { role: "user" },
      turn({ inputTokens: 100, cost: { total: 0.25 } }),
      turn({ inputTokens: 100 }),
      turn({ inputTokens: 100, cost: { total: 0.5 } }),
    ])).toEqual({ total: 0.75, unpricedTurns: 1 });
  });

  it("is zero before the first turn reports usage and unknown when no turn has a price", () => {
    expect(threadModelCost([])).toEqual({ total: 0, unpricedTurns: 0 });
    expect(threadModelCost([{ role: "user" }, { role: "assistant" }])).toEqual({ total: 0, unpricedTurns: 0 });
    expect(threadModelCost([turn({ inputTokens: 100 })])).toBeUndefined();
  });
});

describe("formatRunCost", () => {
  it("shows cents, and that a tiny cost is not free", () => {
    expect([0, 0.001, 0.005, 1.234].map(formatRunCost)).toEqual(["$0.00", "<$0.01", "$0.01", "$1.23"]);
  });
});
