import type { UIMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { latestFileToolCallKey } from "./use-thread-chat-diff";

const reply = (id: string, tools: string[]): UIMessage => ({
  id,
  role: "assistant",
  parts: tools.map((toolName, index) => ({
    type: "dynamic-tool",
    toolName,
    toolCallId: `${id}-${index}`,
    state: "output-available",
    input: {},
    output: "ok",
  })),
});

describe("latestFileToolCallKey", () => {
  it("changes when a tool may have changed files, but not when older messages load", () => {
    const latest = reply("a2", ["read_file", "edit_file"]);
    const key = latestFileToolCallKey([latest]);

    expect(latestFileToolCallKey([reply("a1", ["run", "edit_file"]), latest])).toBe(key);
    expect(latestFileToolCallKey([latest, reply("a3", ["read_file"])])).toBe(key);
    expect(latestFileToolCallKey([reply("a2", ["read_file", "edit_file", "run"])])).not.toBe(key);
  });
});
