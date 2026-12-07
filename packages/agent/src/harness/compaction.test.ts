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

  it("keeps OpenAI's compaction item, which the next request must send back, and drops other provider parts", () => {
    const item = { type: "custom" as const, kind: "openai.compaction" as const, providerMetadata: { openai: { itemId: "cmp_1", encryptedContent: "enc" } } };
    expect(through([item, { type: "custom", kind: "openai.other" }])).toEqual([item]);
  });

  it("shows no notice for a summary block that came back empty", () => {
    expect(through([
      { type: "text-start", id: "a", providerMetadata: { anthropic: { type: "compaction" } } },
      { type: "text-end", id: "a" },
    ])).toEqual([]);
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
