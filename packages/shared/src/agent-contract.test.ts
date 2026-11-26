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
