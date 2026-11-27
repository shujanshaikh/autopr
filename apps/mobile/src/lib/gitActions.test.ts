import type { ThreadGitStatus } from "@autopr/backend/convex/lib/gitStatus";
import { resolveThreadGitActions } from "@autopr/backend/convex/lib/threadGitActions";
import { describe, expect, it } from "vite-plus/test";

import { gitStatusSummary, rowAction, rowDetail, rowLabel } from "./gitActions";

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

const changedFile = (path: string) => ({
  path,
  indexStatus: " ",
  workingTreeStatus: "M",
  additions: 3,
  deletions: 1,
});

describe("overview rows", () => {
  it("folds the push into Create PR while the branch is unpushed", () => {
    const resolution = resolveThreadGitActions(status({ aheadCount: 2, aheadOfBaseCount: 2 }));

    expect(rowAction("pr", resolution)).toBe("push_create_pr");
    expect(rowLabel("pr", resolution)).toBe("Create PR");
    expect(resolution.actions.push_create_pr.enabled).toBe(true);
  });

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

  it("puts each status fact on the row it belongs to", () => {
    const dirty = status({
      hasWorkingTreeChanges: true,
      changedFiles: [changedFile("a.ts"), changedFile("b.ts")],
    });

    expect(rowDetail("commit", dirty)).toBe("2 files changed");
    expect(rowDetail("push", status({ aheadCount: 1 }))).toBe("1 commit ahead");
    expect(rowDetail("pull", status({ behindCount: 3 }))).toBe("3 commits behind");
    expect(rowDetail("commit", status())).toBeUndefined();
  });
});

describe("gitStatusSummary", () => {
  it("summarizes a clean branch", () => {
    expect(gitStatusSummary(status())).toBe("Clean");
  });

  it("chains the facts a branch is carrying", () => {
    expect(gitStatusSummary(status({
      hasWorkingTreeChanges: true,
      changedFiles: [changedFile("a.ts")],
      aheadCount: 2,
      pullRequest: {
        number: 4,
        title: "t",
        url: "u",
        state: "open",
        draft: false,
      },
    }))).toBe("1 file changed · 2 ahead · PR #4 open");
    expect(gitStatusSummary(status({
      pullRequest: {
        number: 4,
        title: "t",
        url: "u",
        state: "open",
        draft: false,
        checks: {
          headSha: "a".repeat(40),
          total: 2,
          passed: 1,
          failed: 1,
          pending: 0,
          neutral: 0,
          truncated: false,
          failedNames: ["lint"],
        },
      },
    }))).toBe("Clean · PR #4 · 1 CI failed");
  });

  it("says so when the workspace is not a repository", () => {
    expect(gitStatusSummary(status({ isRepo: false }))).toBe("Not a Git repository");
    expect(gitStatusSummary(undefined)).toBe("Checking status…");
  });
});
