import { describe, expect, it } from "vite-plus/test";

import {
  formatRecordingDuration,
  readAssistantRunMetadata,
  recordingDisplayTitle,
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
