import { describe, expect, it } from "vite-plus/test";

import {
  bashHeaderLabel,
  displayToolLabel,
  formatToolSummaryLine,
  isContentDetailsOutput,
  isExploreTool,
  isToolDiffPayload,
  shortDirectory,
  toolSlugFromPart,
} from "./tool-parts";

describe("toolSlugFromPart", () => {
  it("reads typed parts by their type and dynamic parts by their tool name", () => {
    expect(toolSlugFromPart("tool-sub-agent")).toBe("sub-agent");
    expect(toolSlugFromPart("dynamic-tool", "edit_file")).toBe("edit_file");
  });

  it("treats only edit, write, bash, computer, and plan as primary tools", () => {
    expect(isExploreTool("tool-read")).toBe(true);
    expect(isExploreTool("dynamic-tool", "bash")).toBe(false);
    expect(isExploreTool("dynamic-tool", "plan")).toBe(false);
  });
});

describe("bashHeaderLabel", () => {
  it("describes a shell command by what it does", () => {
    expect(bashHeaderLabel({ command: "pnpm vitest run" })).toBe("Run tests");
    expect(bashHeaderLabel({ command: "pnpm run dev" })).toBe("Start dev server");
    expect(bashHeaderLabel({ command: "rg useState src" })).toBe("Search files");
    expect(bashHeaderLabel({ command: "make release" })).toBe("Run shell command");
  });
});

describe("formatToolSummaryLine", () => {
  it("summarizes file, search, and shallow inputs", () => {
    expect(formatToolSummaryLine("read", { path: "/repo/src/a.ts" })).toBe("a.ts");
    expect(formatToolSummaryLine("grep", { path: "src", pattern: "x", glob: "*.ts" })).toBe("src pattern=x include=*.ts");
    expect(formatToolSummaryLine("find", { path: "src", pattern: "*.ts", glob: "x" })).toBe("src pattern=*.ts");
    expect(formatToolSummaryLine("bash", { command: "  pnpm   test " })).toBe("pnpm test");
    expect(formatToolSummaryLine("custom", { a: 1, b: null })).toBe("a=1 b=null");
    expect(formatToolSummaryLine("custom", { nested: { a: 1 } })).toBe("");
    expect(formatToolSummaryLine("plan", { goal: "Add retries to the fetch client" })).toBe("Add retries to the fetch client");
  });
});

describe("shortDirectory", () => {
  it("keeps the last two segments of a directory", () => {
    expect(shortDirectory("/repo/apps/mobile/src")).toBe("mobile/src");
    expect(shortDirectory("src")).toBe("src");
  });
});

describe("isToolDiffPayload", () => {
  it("accepts a pierre diff with a patch or new content and rejects malformed ones", () => {
    expect(isToolDiffPayload({ renderer: "pierre", patch: "" })).toBe(true);
    expect(isToolDiffPayload({ renderer: "pierre", newContent: "x", oldContent: null })).toBe(true);
    expect(isToolDiffPayload({ renderer: "pierre" })).toBe(false);
    expect(isToolDiffPayload({ renderer: "pierre", patch: "", status: "renamed" })).toBe(false);
  });
});

describe("isContentDetailsOutput", () => {
  it("accepts string content with object details only", () => {
    expect(isContentDetailsOutput({ content: "ok", details: { path: "a.ts" } })).toBe(true);
    expect(isContentDetailsOutput({ content: "ok", details: [] })).toBe(false);
    expect(isContentDetailsOutput({ content: "ok", details: null })).toBe(false);
    expect(isContentDetailsOutput({ content: 1, details: {} })).toBe(false);
  });
});

describe("crew tools", () => {
  it("labels crew tool calls and keeps long briefs out of the summary line", () => {
    expect(displayToolLabel("crew_start")).toBe("Start crew thread");
    expect(formatToolSummaryLine("crew_start", { title: "Fix login", prompt: "x".repeat(5_000) })).toBe("Fix login");
    expect(formatToolSummaryLine("crew_read", { threadId: "abc", messages: 6 })).toBe("");
  });
});
