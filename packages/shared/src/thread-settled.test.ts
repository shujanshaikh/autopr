import { describe, expect, it } from "vite-plus/test";

import { isThreadSettled, mergeThreadLists, settledThreadsBefore, THREAD_AUTO_SETTLE_DAYS } from "./thread-settled";

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;

describe("settledThreadsBefore", () => {
  it("rounds the settle cutoff down to the hour so every caller asks for the same live range", () => {
    const now = Date.UTC(2026, 11, 15, 13, 42, 7);
    const cutoff = settledThreadsBefore(now);
    expect(cutoff).toBe(Date.UTC(2026, 11, 12, 13));
    expect(settledThreadsBefore(now + 10 * 60 * 1_000)).toBe(cutoff);
    expect(isThreadSettled({ updatedAt: cutoff - 1 }, now)).toBe(true);
    expect(now - cutoff).toBeGreaterThanOrEqual(THREAD_AUTO_SETTLE_DAYS * DAY_MS);
    expect(now - cutoff).toBeLessThan(THREAD_AUTO_SETTLE_DAYS * DAY_MS + HOUR_MS);
  });
});

describe("mergeThreadLists", () => {
  it("keeps the first copy of each thread across lists", () => {
    const merged = mergeThreadLists([
      [{ threadId: "a", source: "live" }, { threadId: "b", source: "live" }],
      undefined,
      [{ threadId: "b", source: "page" }, { threadId: "c", source: "page" }],
    ]);
    expect(merged).toEqual([
      { threadId: "a", source: "live" },
      { threadId: "b", source: "live" },
      { threadId: "c", source: "page" },
    ]);
  });
});
