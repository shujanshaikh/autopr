import type { ThreadDiffEntry } from "@autopr/shared/thread-diff";
import { describe, expect, it } from "vite-plus/test";

import {
  changeCountLabel,
  changedFilesForMessage,
  createDiffPromptContext,
  mergeChangedFilesWithWorkspace,
} from "./thread-diff";
import { parseThreadDiffSearch } from "./thread-diff-search";

const entry: ThreadDiffEntry = {
  id: "message:0",
  messageId: "message",
  file: "src/example.ts",
  patch: [
    "--- src/example.ts\tbefore",
    "+++ src/example.ts\tafter",
    "@@ -1,3 +1,3 @@",
    " const first = 1;",
    "-const value = 1;",
    "+const value = 2;",
    " const last = 3;",
  ].join("\n"),
  additions: 1,
  deletions: 1,
  status: "modified",
};

describe("diff prompt contexts", () => {
  it("groups a completed run by path and points to the latest change", () => {
    const secondChange = {
      ...entry,
      id: "message:1",
      additions: 3,
      deletions: 2,
    };
    const otherMessage = {
      ...entry,
      id: "other:0",
      messageId: "other",
      additions: 20,
    };

    const files = changedFilesForMessage([entry, secondChange, otherMessage], "message");

    expect(files).toEqual([{
      entry: secondChange,
      additions: 4,
      deletions: 3,
    }]);
  });

  it("fills missing stored diff metadata from the final workspace status", () => {
    expect(mergeChangedFilesWithWorkspace([], [
      {
        path: "src/App.tsx",
        indexStatus: " ",
        workingTreeStatus: "M",
        additions: 12,
        deletions: 4,
      },
    ])).toEqual([
      {
        file: "src/App.tsx",
        additions: 12,
        deletions: 4,
      },
    ]);
  });

  it("keeps stored diffs clickable and de-duplicates absolute tool paths", () => {
    const changedFile = {
      entry: { ...entry, file: "/workspace/src/example.ts" },
      additions: 2,
      deletions: 1,
    };

    expect(mergeChangedFilesWithWorkspace([changedFile], [
      {
        path: "src/example.ts",
        indexStatus: "M",
        workingTreeStatus: " ",
        additions: 1,
        deletions: 1,
      },
    ])).toEqual([
      {
        file: "src/example.ts",
        additions: 1,
        deletions: 1,
        changedFile,
      },
    ]);
  });

  it("extracts visible selected lines from a patch when full contents are omitted", () => {
    const context = createDiffPromptContext(entry, {
      start: 2,
      end: 3,
      side: "additions",
    });

    expect(context.content).toBe("2: const value = 2;\n3: const last = 3;");
  });

  it("parses a shareable line-range target as the router delivers it", () => {
    const expected = {
      diff: "message:0",
      diffFile: "src/example.ts",
      line: 2,
      lineEnd: 3,
      side: "deletions",
      endSide: "additions",
    };
    expect(parseThreadDiffSearch({ ...expected, line: 2, lineEnd: 3 })).toEqual(expected);
    expect(parseThreadDiffSearch({ ...expected, line: "2", lineEnd: "3" })).toEqual(expected);
  });
});

describe("changeCountLabel", () => {
  it("marks a count that does not cover the whole thread yet", () => {
    expect([changeCountLabel(0, true), changeCountLabel(3, false), changeCountLabel(3, true), changeCountLabel(120, true)])
      .toEqual([undefined, "3", "3+", "99+"]);
  });
});
