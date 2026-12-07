import type { ThreadGitStatus } from "@autopr/backend/convex/lib/gitStatus";
import { resolveThreadGitActions } from "@autopr/backend/convex/lib/threadGitActions";
import { describe, expect, it } from "vite-plus/test";

import { rowAction, rowLabel } from "./gitActions";

function status(overrides: Partial<ThreadGitStatus> = {}): ThreadGitStatus {
  return {
    isRepo: true,
    currentBranch: "feat/mobile",
    detachedHead: false,
    baseBranch: "main",
    hasWorkingTreeChanges: false,
    changedFiles: [],
    changedFilesTruncated: false,
    hasRemote: true,
    hasUpstream: true,
    remoteStatus: "available",
    aheadCount: 0,
    behindCount: 0,
    aheadOfBaseCount: 0,
    diverged: false,
    kind: "synchronized",
    checkedAt: 0,
    ...overrides,
  };
}

describe("overview rows", () => {
  it("opens an existing pull request instead of creating another", () => {
    const resolution = resolveThreadGitActions(status({
      pullRequest: {
        number: 7,
        title: "Ship it",
        url: "https://github.com/o/r/pull/7",
        state: "open",
        draft: false,
      },
    }));

    expect(rowAction("pr", resolution)).toBe("view_pr");
    expect(rowLabel("pr", resolution)).toBe("View PR");
  });
});
