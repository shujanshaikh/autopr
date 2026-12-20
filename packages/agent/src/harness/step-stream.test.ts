import { describe, expect, it } from "vite-plus/test";

import { StepStream } from "./step-stream";

describe("StepStream", () => {
  it("ends a repeated block before starting its replacement", () => {
    const step = new StepStream();
    const start = { type: "text-start", id: "0" } as const;
    step.write(start);
    step.write({ type: "reasoning-start", id: "0" });

    expect(step.write(start)).toEqual([{ type: "text-end", id: "0" }, start]);
    expect(step.close(() => "interrupted")).toEqual([
      { type: "reasoning-end", id: "0" },
      { type: "text-end", id: "0" },
      { type: "finish-step" },
    ]);
  });

  it("only closes the blocks that have not already ended", () => {
    const step = new StepStream();
    step.write({ type: "reasoning-start", id: "0" });
    step.write({ type: "text-start", id: "0" });
    step.write({ type: "text-start", id: "1" });
    const end = { type: "text-end", id: "0" } as const;
    expect(step.write(end)).toEqual([end]);
    expect(step.write(end)).toEqual([]);

    expect(step.close(() => "interrupted")).toEqual([
      { type: "reasoning-end", id: "0" },
      { type: "text-end", id: "1" },
      { type: "finish-step" },
    ]);
  });

  it("forwards preliminary output only between tool input and final output", () => {
    const step = new StepStream();
    const progress = { type: "tool-output-available", toolCallId: "0", output: "partial", preliminary: true } as const;

    expect(step.write(progress)).toEqual([]);
    step.write({ type: "tool-input-start", toolCallId: "0", toolName: "bash" });
    expect(step.write(progress)).toEqual([]);
    step.write({ type: "tool-input-available", toolCallId: "0", toolName: "bash", input: {} });
    expect(step.write(progress)).toEqual([progress]);
    step.write({ type: "tool-output-available", toolCallId: "0", output: "done" });
    expect(step.write(progress)).toEqual([]);
  });
});
