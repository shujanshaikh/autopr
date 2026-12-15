import { describe, expect, it } from "vite-plus/test";

import { clip, contextLimit, estimateTokens, keptCount, transcript } from "./compaction";
import type { Entry } from "./conversation";

const user = (text: string): Entry => ({ kind: "user", text, messages: [{ role: "user", content: `context\n${text}` }] });
const step = (id: string, chars: number): Entry => ({
  kind: "step",
  messages: [
    { role: "assistant", content: [{ type: "reasoning", text: "secret thought" }, { type: "text", text: `Running ${id}.` }, { type: "tool-call", toolCallId: id, toolName: "bash", input: { command: id } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "bash", output: { type: "text", value: "x".repeat(chars) } }] },
  ],
});

describe("contextLimit", () => {
  it("leaves room for a reply and never grows past 200,000 tokens", () => {
    const model = (inputLimit?: number) => contextLimit({ model: "test", inputLimit });
    expect(model(64_000)).toBe(47_616);
    expect(model(1_000_000)).toBe(200_000);
    expect(model()).toBe(183_616);
  });
});

describe("estimateTokens", () => {
  it("counts an image as a fixed size, not by its bytes", () => {
    expect(estimateTokens([{ role: "user", content: [{ type: "file", mediaType: "image/png", data: new Uint8Array(1_000_000) }] }])).toBe(1_200);
    expect(estimateTokens([{ role: "user", content: "x".repeat(400) }])).toBe(100);
  });
});

describe("keptCount", () => {
  it("keeps about 20,000 recent tokens in whole steps", () => {
    expect(keptCount([user("Go"), step("a", 40_000), step("b", 40_000), step("c", 30_000)], 200_000)).toBe(2);
    expect(keptCount([user("Go"), step("a", 40_000)], 200_000)).toBe(2);
  });

  it("keeps a large last step unless it alone fills half the context", () => {
    expect(keptCount([user("Go"), step("a", 200_000)], 200_000)).toBe(1);
    expect(keptCount([user("Go"), step("a", 500_000)], 200_000)).toBe(0);
  });
});

describe("clip", () => {
  it("never leaves half an emoji behind", () => {
    expect(clip(`abc😀def`, 4)).toBe("abc\n[4 more characters left out]");
  });
});

describe("transcript", () => {
  it("writes the conversation as text, with long results cut and reasoning left out", () => {
    const text = transcript([user("Fix it"), step("ls", 5_000)]);
    expect(text).toContain("[User]: Fix it\n\n[Assistant]: Running ls.\n\n[Assistant tool calls]: bash(command=\"ls\")\n\n[Tool result]: xxx");
    expect(text).toContain("[3000 more characters left out]");
    expect(text).not.toContain("secret thought");
  });
});
