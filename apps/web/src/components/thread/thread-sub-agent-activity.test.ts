import type { UIMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { latestSubAgentActivity } from "./thread-sub-agent-activity";

describe("latestSubAgentActivity", () => {
  it("ignores older turns and reports failed child calls", () => {
    const messages = [
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{
          type: "tool-sub-agent",
          toolCallId: "old-call",
          state: "output-available",
          input: { description: "Old task" },
          output: { content: "done" },
        }],
      },
      {
        id: "user-2",
        role: "user",
        parts: [{ type: "text", text: "Try again" }],
      },
      {
        id: "assistant-2",
        role: "assistant",
        parts: [{
          type: "tool-sub-agent",
          toolCallId: "failed-call",
          state: "output-error",
          input: { description: "Check build" },
          errorText: "failed",
        }],
      },
    ] as UIMessage[];

    expect(latestSubAgentActivity(messages)).toEqual({
      messageId: "assistant-2",
      tasks: [{ toolCallId: "failed-call", assistantMessageId: "assistant-2", description: "Check build", prompt: "", status: "failed", inputReady: true }],
    });
  });
});
