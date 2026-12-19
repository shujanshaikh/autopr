import { describe, expect, it } from "vite-plus/test";

import { TurnRecorder } from "./record";
import { StepStream } from "./step-stream";

describe("StepStream", () => {
  it.each([
    ["text", "reasoning"],
    ["reasoning", "text"],
  ] as const)("finishes interrupted %s and %s blocks that share an ID", (first, second) => {
    const step = new StepStream();
    const recorder = new TurnRecorder();
    for (const type of [first, second]) {
      for (const chunk of step.write({ type: `${type}-start`, id: "0" })) recorder.apply(chunk);
      for (const chunk of step.write({ type: `${type}-delta`, id: "0", delta: type })) recorder.apply(chunk);
    }
    for (const chunk of step.close(() => "interrupted")) recorder.apply(chunk);

    expect(recorder.parts).toEqual([
      { type: "step-start" },
      { type: first, text: first, state: "done" },
      { type: second, text: second, state: "done" },
    ]);
  });

  it("only closes the blocks that have not already ended", () => {
    const step = new StepStream();
    step.write({ type: "reasoning-start", id: "0" });
    step.write({ type: "text-start", id: "0" });
    step.write({ type: "text-start", id: "1" });
    step.write({ type: "text-end", id: "0" });

    expect(step.close(() => "interrupted")).toEqual([
      { type: "reasoning-end", id: "0" },
      { type: "text-end", id: "1" },
      { type: "finish-step" },
    ]);
  });
});
