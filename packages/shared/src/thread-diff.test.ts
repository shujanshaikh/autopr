import type { UIMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { extractThreadDiffEntries } from "./thread-diff";

const message = (...parts: object[]) => ({ id: "assistant-1", parts: parts as UIMessage["parts"] });

const tool = (type: string, input: unknown, output: unknown, extra: object = {}) => ({
  type,
  toolCallId: `${type}:${JSON.stringify(input)}`,
  state: "output-available",
  input,
  output,
  ...extra,
});

describe("extractThreadDiffEntries", () => {
  it("extracts stored edit tool diffs and counts their changes", () => {
    expect(extractThreadDiffEntries([message(tool("tool-edit", { path: "src/a.ts" }, {
      content: "Edited.",
      details: {
        path: "src/a.ts",
        diff: {
          renderer: "pierre",
          patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new",
          oldContent: "old",
          newContent: "new",
        },
      },
    }))])).toEqual([
      expect.objectContaining({
        id: "assistant-1:0",
        file: "src/a.ts",
        additions: 1,
        deletions: 1,
        status: "modified",
      }),
    ]);
  });

  it("derives edit diffs from their inputs and skips writes, failures, and running calls", () => {
    const ok = { ok: true, text: "Edited src/a.ts: 1 replacement." };
    const entries = extractThreadDiffEntries([message(
      tool("tool-edit", { path: "src/a.ts", edits: [{ oldText: "old\n", newText: "new\nmore\n" }] }, ok),
      tool("tool-write", { path: "src/b.ts", content: "b\n" }, { ok: true, text: "Wrote 2 bytes to src/b.ts." }),
      tool("tool-edit", { path: "src/c.ts", edits: [{ oldText: "x", newText: "y" }] }, { ok: false, text: "no match" }),
      tool("tool-write", { path: "src/d.ts", content: "d" }, { ok: true, text: "chunk" }, { preliminary: true }),
      tool("dynamic-tool", { path: "src/a.ts", edits: [{ oldText: "new", newText: "newer" }] }, ok, { toolName: "edit" }),
    )]);

    expect(entries).toEqual([
      expect.objectContaining({
        file: "src/a.ts",
        additions: 2,
        deletions: 1,
        status: "modified",
        oldContent: "old\n",
        newContent: "new\nmore\n",
      }),
      expect.objectContaining({ file: "src/a.ts", id: "assistant-1:4", additions: 1, deletions: 1 }),
    ]);
  });

  it("infers added and deleted files from their contents", () => {
    const diffEntry = (diff: object) => extractThreadDiffEntries([message(tool("tool-write", { path: "f" }, {
      content: "",
      details: { path: "f", diff: { renderer: "pierre", patch: "", ...diff } },
    }))])[0]?.status;

    expect(diffEntry({ oldContent: null, newContent: "x" })).toBe("added");
    expect(diffEntry({ oldContent: "x", newContent: "" })).toBe("deleted");
    expect(diffEntry({ oldContent: "x", newContent: "y", status: "added" })).toBe("added");
  });
});
