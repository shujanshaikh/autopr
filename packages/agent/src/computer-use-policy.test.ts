import { describe, expect, it } from "vite-plus/test";

import { computerUsePolicy } from "./computer-use-policy";

describe("computerUsePolicy", () => {
  it("removes the desktop when the thread disables computer use, even in demo mode", () => {
    const policy = computerUsePolicy({ computerUseEnabled: false, demoEnabled: true });
    expect(policy.computer).toBe(false);
    expect(policy.instructions).toContain("Computer use is disabled");
  });

  it("allows recording only in demo mode", () => {
    expect(computerUsePolicy({}).computer).toEqual({ recordingEnabled: false });
    expect(computerUsePolicy({ demoEnabled: true }).computer).toEqual({ recordingEnabled: true });
  });
});
