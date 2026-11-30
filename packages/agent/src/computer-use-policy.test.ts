import { describe, expect, it } from "vite-plus/test";

import { computerUsePolicy, mentionsComputerUse } from "./computer-use-policy";

describe("computerUsePolicy", () => {
  it("leaves the desktop out unless the user mentions it or the thread records a demo", () => {
    const policy = computerUsePolicy({ mentioned: false, demoEnabled: false });
    expect(policy.computer).toBe(false);
    expect(policy.instructions).toContain("Computer use is off");
  });

  it("asks the model to check the request before using a mentioned computer", () => {
    const policy = computerUsePolicy({ mentioned: true, demoEnabled: false });
    expect(policy.computer).toEqual({ recordingEnabled: false });
    expect(policy.instructions).toContain("only if that message asks you to use it");
  });

  it("allows recording only in demo mode", () => {
    expect(computerUsePolicy({ mentioned: false, demoEnabled: true }).computer).toEqual({ recordingEnabled: true });
  });
});

describe("mentionsComputerUse", () => {
  it.each([
    "use computer use to test",
    "Test it with Computer-Use please",
    "use the computer to check the page",
    "Use the `computer` tool to test the login page",
  ])("hears %j", (text) => {
    expect(mentionsComputerUse([{ role: "user", content: text }])).toBe(true);
  });

  it("reads text parts of the latest user message only", () => {
    expect(mentionsComputerUse([
      { role: "user", content: [{ type: "text", text: "use computer use to test" }] },
      { role: "assistant", content: "Done." },
      { role: "user", content: [{ type: "text", text: "Now rename the button" }] },
    ])).toBe(false);
    expect(mentionsComputerUse([{ role: "user", content: "Fix the computer science quiz page" }])).toBe(false);
  });
});
