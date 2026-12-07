import type { UIMessageChunk } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { compactionNotices, replyText } from "./compaction";

const through = (chunks: UIMessageChunk[]) => {
  const notices = compactionNotices();
  return chunks.flatMap((chunk) => notices(chunk));
};

describe("compactionNotices", () => {
  it("turns Claude's summary of the earlier conversation into one notice instead of reply text", () => {
    const summary = { anthropic: { type: "compaction" } };
    expect(through([
      { type: "text-start", id: "a", providerMetadata: summary },
      { type: "text-delta", id: "a", delta: "Fixed sum(). " },
      { type: "text-delta", id: "a", delta: "Tests pass." },
      { type: "text-end", id: "a" },
      { type: "text-start", id: "b" },
      { type: "text-delta", id: "b", delta: "Continuing." },
      { type: "text-end", id: "b" },
    ])).toEqual([
      { type: "data-compaction", data: { summary: "Fixed sum(). Tests pass." } },
      { type: "text-start", id: "b" },
      { type: "text-delta", id: "b", delta: "Continuing." },
      { type: "text-end", id: "b" },
    ]);
  });

  it("marks an OpenAI compaction, whose content is not readable, and drops other provider parts", () => {
    expect(through([
      { type: "custom", kind: "openai.compaction" },
      { type: "custom", kind: "openai.other" },
    ])).toEqual([{ type: "data-compaction", data: {} }]);
  });
});

describe("replyText", () => {
  it("leaves the provider's summary out of a helper's reply", () => {
    expect(replyText([
      { type: "text", text: "Summary of earlier work.", providerMetadata: { anthropic: { type: "compaction" } } },
      { type: "reasoning", text: "thinking" },
      { type: "text", text: " The bug is in parse.js. " },
    ])).toBe("The bug is in parse.js.");
  });
});
