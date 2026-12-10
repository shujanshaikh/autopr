import { describe, expect, it } from "vite-plus/test";

import { displayToolLabel, formatToolSummaryLine, isContentDetailsOutput, isToolDiffPayload } from "./tool-parts";

describe("tool rows for the agent's own tools", () => {
  it("names a helper by its task and a history read without its paging numbers", () => {
    expect(displayToolLabel("sub-agent")).toBe("Sub-agent");
    expect(formatToolSummaryLine("sub-agent", { description: "Check other callers", prompt: "a long brief", access: "read" })).toBe("Check other callers");
    expect(displayToolLabel("thread_read")).toBe("Read thread");
    expect(formatToolSummaryLine("thread_read", { messages: 5, skip: 0 })).toBe("");
  });
});

describe("tool output guards", () => {
  it("accepts a diff with a patch or new content and rejects malformed fields", () => {
    expect(isToolDiffPayload({ renderer: "pierre", patch: "", oldContent: null, status: "added" })).toBe(true);
    expect(isToolDiffPayload({ renderer: "pierre", newContent: "x", truncated: false })).toBe(true);
    expect(isToolDiffPayload({ renderer: "pierre", fileName: "a.ts" })).toBe(false);
    expect(isToolDiffPayload({ renderer: "pierre", patch: "", status: "renamed" })).toBe(false);
    expect(isToolDiffPayload({ renderer: "pierre", patch: "", fileName: undefined })).toBe(false);
    expect(isToolDiffPayload({ renderer: "other", patch: "" })).toBe(false);
  });

  it("recognises content with details", () => {
    expect(isContentDetailsOutput({ content: "ok", details: {} })).toBe(true);
    expect(isContentDetailsOutput({ content: "ok", details: [] })).toBe(false);
    expect(isContentDetailsOutput({ content: 1, details: {} })).toBe(false);
  });
});
