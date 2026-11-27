import { describe, expect, it } from "vite-plus/test";

import { collectDemoRecordings, DEMO_RECORDING_TYPE } from "./agent-contract";

describe("collectDemoRecordings", () => {
  it("finds nested recordings once per id", () => {
    const first = { type: DEMO_RECORDING_TYPE, id: "a" };
    const second = { type: DEMO_RECORDING_TYPE, id: "b" };

    expect(collectDemoRecordings({
      details: { recording: first, recordings: [first, second] },
      other: { type: "image", id: "c" },
    })).toEqual([first, second]);
  });
});

describe("DemoRecordingMetadata", () => {
  it("reads a mistyped optional field as absent and drops unknown keys", () => {
    expect(collectDemoRecordings([{ type: DEMO_RECORDING_TYPE, id: "a", title: 4, url: "https://x", extra: true }]))
      .toEqual([{ type: DEMO_RECORDING_TYPE, id: "a", url: "https://x" }]);
  });

  it("ignores objects without a string id", () => {
    expect(collectDemoRecordings({ type: DEMO_RECORDING_TYPE, id: 1 })).toEqual([]);
  });
});
