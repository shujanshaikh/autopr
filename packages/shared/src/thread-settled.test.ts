import { describe, expect, it } from "vite-plus/test";

import { settledThreadsBefore } from "./thread-settled";

describe("settledThreadsBefore", () => {
  it("rounds the settle cutoff down to the hour so every caller asks for the same live range", () => {
    const now = Date.UTC(2026, 11, 15, 13, 42, 7);
    expect(settledThreadsBefore(now)).toBe(Date.UTC(2026, 11, 12, 13));
    expect(settledThreadsBefore(now + 10 * 60 * 1_000)).toBe(Date.UTC(2026, 11, 12, 13));
  });
});
