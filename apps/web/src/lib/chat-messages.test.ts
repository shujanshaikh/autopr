import { describe, expect, it } from "vite-plus/test";

import { sanitizeStoppedAssistantParts } from "./chat-messages";

describe("stopped assistant parts", () => {
  it("removes unfinished typed tools when an assistant run settles", () => {
    const parts = [
      {
        type: "tool-grep",
        toolCallId: "grep-stuck",
        state: "input-available",
        input: { pattern: "todo" },
      },
      {
        type: "tool-bash",
        toolCallId: "bash-complete",
        state: "output-available",
        input: { command: "pwd" },
        output: { content: "/workspace", details: {} },
      },
    ] as Parameters<typeof sanitizeStoppedAssistantParts>[0];

    expect(sanitizeStoppedAssistantParts(parts)).toEqual([parts[1]]);
  });

  it("removes a tool that was still streaming output when the run stopped", () => {
    const parts = [
      {
        type: "tool-run",
        toolCallId: "run-streaming",
        state: "output-available",
        preliminary: true,
        input: { command: "pnpm test" },
        output: { text: "partial chunk" },
      },
    ] as Parameters<typeof sanitizeStoppedAssistantParts>[0];

    expect(sanitizeStoppedAssistantParts(parts)).toEqual([]);
  });
});
