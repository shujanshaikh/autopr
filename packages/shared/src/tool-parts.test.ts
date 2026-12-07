import { describe, expect, it } from "vite-plus/test";

import { displayToolLabel, formatToolSummaryLine } from "./tool-parts";

describe("tool rows for the agent's own tools", () => {
  it("names a helper by its task and a history read without its paging numbers", () => {
    expect(displayToolLabel("sub-agent")).toBe("Sub-agent");
    expect(formatToolSummaryLine("sub-agent", { description: "Check other callers", prompt: "a long brief", access: "read" })).toBe("Check other callers");
    expect(displayToolLabel("thread_read")).toBe("Read thread");
    expect(formatToolSummaryLine("thread_read", { messages: 5, skip: 0 })).toBe("");
  });
});
