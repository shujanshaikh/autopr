import { describe, expect, it, vi } from "vite-plus/test";
import { agentToolSettings } from "./agent-tool-settings";

describe("agentToolSettings", () => {
  it("removes computer and delegation tools when the thread disables them", () => {
    expect(agentToolSettings({
      computerUseEnabled: false, subAgentsEnabled: false, demoEnabled: true,
    }, vi.fn())).toEqual({ computer: false, subAgent: false });
  });

  it("keeps both tools for legacy threads and lets each be disabled independently", () => {
    const run = vi.fn();
    expect(agentToolSettings({}, run)).toEqual({ computer: { recordingEnabled: false }, subAgent: { run } });
    expect(agentToolSettings({ subAgentsEnabled: false, demoEnabled: true }, run))
      .toEqual({ computer: { recordingEnabled: true }, subAgent: false });
  });
});
