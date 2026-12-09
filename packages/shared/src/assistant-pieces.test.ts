import type { UIMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { assembleAssistantParts, assistantPieces, missingAssistantPieces, pieceCacheKey, settledPartsCount } from "./assistant-pieces";

type Parts = UIMessage["parts"];

const reply = { role: "assistant", messageId: "m1", parts: [{ type: "text", text: "tail" }], partsPieces: ["a", "b"] };

describe("assistant pieces", () => {
  it("requests only the pieces that are not cached", () => {
    const messages = [reply, { role: "user", messageId: "m2", parts: [], partsPieces: ["x"] }, { role: "assistant", messageId: "m3", parts: [] }];

    expect(missingAssistantPieces(messages, {})).toEqual([{ messageId: "m1", piece: "a" }, { messageId: "m1", piece: "b" }]);
    expect(missingAssistantPieces(messages, { "m1/a": [] })).toEqual([{ messageId: "m1", piece: "b" }]);
  });

  it("assembles a reply from its pieces, then the open piece, then the inline tail", () => {
    const message = { ...reply, partsOpenPiece: "c" };
    const cache = {
      [pieceCacheKey({ messageId: "m1", piece: "a" })]: [{ type: "text", text: "1" }],
      [pieceCacheKey({ messageId: "m1", piece: "b" })]: [{ type: "text", text: "2" }],
    };

    expect(assembleAssistantParts(message, cache)).toBeUndefined();
    expect(assembleAssistantParts(message, { ...cache, "m1/c": [{ type: "text", text: "3" }] })?.map((part) => (part as { text: string }).text))
      .toEqual(["1", "2", "3", "tail"]);
  });

  it("reads a reply stored as one blob as a single piece", () => {
    expect(assistantPieces({ role: "assistant", messageId: "m1", partsR2Key: "old/key.json", partsBlobSha256: "abc" })).toEqual(["abc"]);
  });

  it("counts the finished parts before the first unfinished one, without a trailing step start", () => {
    const parts = [
      { type: "step-start" },
      { type: "text", text: "a", state: "done" },
      { type: "tool-run", toolCallId: "1", state: "output-available", input: {}, output: {} },
      { type: "step-start" },
      { type: "tool-run", toolCallId: "2", state: "output-available", input: {}, output: {}, preliminary: true },
      { type: "text", text: "b", state: "done" },
    ] as Parts;

    expect(settledPartsCount(parts)).toBe(3);
    expect(settledPartsCount(parts.slice(0, 4))).toBe(3);
    expect(settledPartsCount([{ type: "text", text: "", state: "streaming" }] as Parts)).toBe(0);
    expect(settledPartsCount([{ type: "step-start" }, { type: "data-note", data: 1 }] as Parts)).toBe(2);
  });
});
