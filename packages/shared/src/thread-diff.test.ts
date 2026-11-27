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
        tool: "edit",
        turn: 1,
        additions: 1,
        deletions: 1,
        status: "modified",
      }),
    ]);
  });

  it("derives edit_file diffs from their inputs and skips writes, failures, and running calls", () => {
    const ok = { text: "OK 0.1s\noutput:\nOne exact match replaced." };
    const entries = extractThreadDiffEntries([message(
      tool("tool-edit_file", { path: "src/a.ts", find: "old\n", replace: "new\nmore\n" }, ok),
      tool("tool-write_file", { path: "src/b.ts", content: "b\n" }, { text: "OK 0.1s\noutput:\nFile written." }),
      tool("tool-edit_file", { path: "src/c.ts", find: "x", replace: "y" }, { text: "FAILED 0.1s\noutput:\nno match" }),
      tool("tool-write_file", { path: "src/d.ts", content: "d" }, { text: "chunk" }, { preliminary: true }),
      tool("dynamic-tool", { path: "src/a.ts", find: "new", replace: "newer" }, ok.text, { toolName: "edit_file" }),
    )]);

    expect(entries).toEqual([
      expect.objectContaining({
        file: "src/a.ts",
        turn: 1,
        additions: 2,
        deletions: 1,
        status: "modified",
        oldContent: "old\n",
        newContent: "new\nmore\n",
      }),
      expect.objectContaining({ file: "src/a.ts", turn: 2, additions: 1, deletions: 1, partIndex: 4 }),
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
