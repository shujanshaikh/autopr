import { describe, expect, it } from "vite-plus/test";

import { estimatedE2BPrice } from "./e2bPricing";

describe("E2B sandbox cost estimates", () => {
  it("never reports a negative cost for invalid metering data", () => {
    expect(estimatedE2BPrice(-1, -2, -512)).toBe(0);
  });
});
