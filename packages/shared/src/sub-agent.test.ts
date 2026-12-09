import type { UIMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { compactSubAgentParts, subAgentStreamKey } from "./sub-agent";

describe("compactSubAgentParts", () => {
  it("shortens long tool output, drops provider metadata, and keeps the newest parts within the budget", () => {
    const parts = [
      { type: "text", text: "first", state: "done" },
      { type: "tool-run", toolCallId: "c1", state: "output-available", input: { command: "ls" }, output: "x".repeat(10_000), callProviderMetadata: { secret: "sig" } },
      { type: "text", text: "last", state: "done" },
    ] as UIMessage["parts"];

    const kept = compactSubAgentParts(parts);
    expect(kept.omitted).toBe(0);
    const tool = kept.parts[1] as { output: string; callProviderMetadata?: unknown };
    expect(tool.output.length).toBeLessThan(4_100);
    expect(tool.output).toContain("6000 more characters not kept");
    expect(tool).not.toHaveProperty("callProviderMetadata");

    const tight = compactSubAgentParts(parts, 200);
    expect(tight.parts).toEqual([{ type: "text", text: "last", state: "done" }]);
    expect(tight.omitted).toBe(2);
  });

  it("makes stream keys from any tool call id", () => {
    expect(subAgentStreamKey("toolu_01AB")).toBe("sub-agent.toolu_01AB");
    expect(subAgentStreamKey("call/1:x")).toBe("sub-agent.call_1_x");
  });
});
