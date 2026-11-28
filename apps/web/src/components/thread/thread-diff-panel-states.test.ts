import type { ThreadDiffEntry } from "@autopr/shared/thread-diff";
import { describe, expect, it } from "vite-plus/test";

import { groupEntriesByFile } from "./thread-diff-panel-states";

const entry = (id: string, status: ThreadDiffEntry["status"]) =>
  ({ id, file: "src/a.ts", status, additions: 1, deletions: 1 }) as ThreadDiffEntry;

describe("groupEntriesByFile", () => {
  it("shows a file recreated after deletion as present again", () => {
    expect(groupEntriesByFile([entry("1", "modified"), entry("2", "deleted"), entry("3", "added")])[0]?.status).toBe("modified");
    expect(groupEntriesByFile([entry("1", "added"), entry("2", "deleted"), entry("3", "added")])[0]?.status).toBe("added");
    expect(groupEntriesByFile([entry("1", "modified"), entry("2", "deleted")])[0]?.status).toBe("deleted");
  });
});
