import { describe, expect, it } from "vite-plus/test";

import {
  formatRecordingDuration,
  getAssistantContextUsage,
  getAssistantRunCost,
  getAssistantRunUsage,
  readAssistantRunMetadata,
  recordingDisplayTitle,
  withAssistantRunMetadata,
} from "./assistant-message-metadata";

describe("formatRecordingDuration", () => {
  it("carries rounded seconds into the next minute", () => {
    expect(formatRecordingDuration(119.6)).toBe("2:00");
  });

  it("shows at least one second", () => {
    expect(formatRecordingDuration(12.4)).toBe("12s");
    expect(formatRecordingDuration(0)).toBe("1s");
  });
});

describe("recordingDisplayTitle", () => {
  it("prefers the title, then a readable file name", () => {
    expect(recordingDisplayTitle({ title: "  Login   flow ", fileName: "x.mp4" })).toBe("Login flow");
    expect(recordingDisplayTitle({ fileName: "/tmp/checkout_flow-demo.mp4" })).toBe("Checkout Flow Demo");
  });

  it("falls back when the file name is only a hash", () => {
    expect(recordingDisplayTitle({ fileName: "3f9a1c2b7d.mp4" })).toBe("Demo Walkthrough");
  });
});

describe("readAssistantRunMetadata", () => {
  it("derives the duration from start and end times", () => {
    expect(readAssistantRunMetadata({ run: { startedAt: 1_000, completedAt: 62_400 } })?.durationSeconds).toBe(61);
  });
});

describe("assistant usage metadata", () => {
  it("fills unreadable token counts with 0 and prefers the requested usage", () => {
    const metadata = {
      usage: { inputTokens: 10, outputTokens: "5", totalTokens: Number.NaN, cost: { total: 0.5, input: null } },
      contextUsage: { totalTokens: 900 },
    };
    expect(getAssistantRunUsage(metadata)).toEqual({
      inputTokens: 10,
      outputTokens: 0,
      totalTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(getAssistantContextUsage(metadata)?.totalTokens).toBe(900);
    expect(getAssistantRunCost(metadata)).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 });
  });

  it("falls back to the other usage when one has no numbers", () => {
    const metadata = { usage: { cost: { total: 1 } }, contextUsage: { inputTokens: 3, cost: "free" } };
    expect(getAssistantRunUsage(metadata)?.inputTokens).toBe(3);
    expect(getAssistantRunCost(metadata)?.total).toBe(1);
  });

  it("reads nothing from metadata whose usage or run is not an object", () => {
    expect(getAssistantRunUsage({ usage: "lots", contextUsage: { inputTokens: 1 } })).toBeNull();
    expect(getAssistantRunUsage([{ usage: { inputTokens: 1 } }])).toBeNull();
    expect(readAssistantRunMetadata({ run: [] })).toBeNull();
    expect(readAssistantRunMetadata({ run: { startedAt: "soon" } })).toBeNull();
    expect(getAssistantRunCost(undefined)).toBeNull();
  });

  it("keeps other metadata when recording the run", () => {
    const run = { startedAt: 1, completedAt: 2, durationSeconds: 0 };
    expect(withAssistantRunMetadata({ usage: { inputTokens: 1 } }, run)).toEqual({ usage: { inputTokens: 1 }, run });
    expect(withAssistantRunMetadata(["x"], run)).toEqual({ run });
  });
});
