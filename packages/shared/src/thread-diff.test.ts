import type { UIMessage } from "ai";
import { createTwoFilesPatch, parsePatch } from "diff";
import { describe, expect, it, vi } from "vite-plus/test";

import { readMachineToolPart } from "./machine-tool-parts";
import { createThreadDiffExtractor, extractThreadDiffEntries } from "./thread-diff";

vi.mock("diff", { spy: true });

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
  it("builds and counts a finished patch once across cloned snapshots", () => {
    const extract = createThreadDiffExtractor();
    const snapshot = (diff = "@@\n-x\n+y", status = "completed") => message(tool("tool-apply_patch", {
      operation: { type: "update_file", path: "a.ts", diff },
    }, { status }, { toolCallId: "call-1" }));
    const first = snapshot();
    const next = snapshot();
    next.parts.push({ type: "text", text: "Done" });
    vi.clearAllMocks();
    expect(extract([first])).toMatchObject([{ additions: 1, deletions: 1 }]);
    expect(extract([next])).toMatchObject([{ additions: 1, deletions: 1 }]);
    readMachineToolPart(next.parts[0]!);
    expect(createTwoFilesPatch).toHaveBeenCalledTimes(1);
    expect(parsePatch).toHaveBeenCalledTimes(1);

    expect(extract([snapshot("@@\n-x\n+z\n+w")])).toMatchObject([{ additions: 2, newContent: "z\nw\n" }]);
    expect(extract([snapshot("@@\n-x\n+z\n+w", "failed")])).toEqual([]);
  });

  it("handles an in-place SDK update from preliminary to finished, then a replay and message switch", () => {
    const extract = createThreadDiffExtractor();
    const edit = (extra = {}) => tool("dynamic-tool", {
      path: "a.ts", edits: [{ oldText: "old", newText: "new" }],
    }, { ok: true, text: "Edited." }, { toolName: "edit", ...extra });
    const published = { ...edit(), preliminary: true };
    expect(extract([message(published)])).toEqual([]);
    published.preliminary = false;
    expect(extract([message({ ...published })])).toHaveLength(1);
    expect(extract([message(edit({ state: "input-available", output: undefined }))])).toEqual([]);
    expect(extract([message()])).toEqual([]);
    expect(extract([message(edit())])).toHaveLength(1);
    const other = { ...message(edit()), id: "assistant-2" };
    expect(extract([other])).toMatchObject([{ id: "assistant-2:0", messageId: "assistant-2" }]);
  });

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
