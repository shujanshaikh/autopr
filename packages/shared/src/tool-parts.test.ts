import { describe, expect, it } from "vite-plus/test";

import { displayToolLabel, formatToolSummaryLine, isContentDetailsOutput, isToolDiffPayload, toolCanChangeFiles } from "./tool-parts";

describe("tool rows for the agent's own tools", () => {
  it("names subagents by title or number and a history read without its paging numbers", () => {
    expect(displayToolLabel("subagent_draft")).toBe("Draft subagent");
    expect(formatToolSummaryLine("subagent_draft", { title: "Check other callers", prompt: "a long brief" })).toBe("Check other callers");
    expect(formatToolSummaryLine("subagent_start", { subagent: "1.2", placement: "fresh" })).toBe("Subagent 1.2");
    expect(formatToolSummaryLine("subagent_message", { subagent: "2", message: "Use  the\nnew API" })).toBe("Subagent 2: Use the new API");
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

describe("tools that can change files", () => {
  it("leaves out reads and keeps writes, shell commands and unknown tools", () => {
    for (const slug of ["read_file", "list_files", "process_logs", "thread_read", "subagent_diff"]) {
      expect(toolCanChangeFiles(slug)).toBe(false);
    }
    for (const slug of ["run", "write_file", "apply_patch", "subagent_start", "some_new_tool"]) {
      expect(toolCanChangeFiles(slug)).toBe(true);
    }
  });
});
