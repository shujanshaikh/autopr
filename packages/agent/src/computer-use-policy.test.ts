import { describe, expect, it } from "vite-plus/test";

import { computerUsePolicy } from "./computer-use-policy";

describe("computerUsePolicy", () => {
  it("gives no desktop to sandboxes without one, whatever the thread asks", () => {
    const policy = computerUsePolicy({ provider: "boat", computerUseEnabled: true, demoEnabled: true });
    expect(policy.computer).toBe(false);
    expect(policy.instructions).toContain("Boat sandbox has no desktop");
  });

  it("removes the desktop when the thread disables computer use, even in demo mode", () => {
    expect(computerUsePolicy({ provider: "e2b", computerUseEnabled: false, demoEnabled: true }).computer).toBe(false);
  });

  it("allows recording only in demo mode", () => {
    expect(computerUsePolicy({ provider: "daytona" }).computer).toEqual({ recordingEnabled: false });
    expect(computerUsePolicy({ provider: "daytona", demoEnabled: true }).computer).toEqual({ recordingEnabled: true });
  });
});
