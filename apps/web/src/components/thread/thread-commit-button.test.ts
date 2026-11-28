import type { ThreadGitStatus } from "@autopr/backend/convex/lib/gitStatus";
import { describe, expect, it } from "vite-plus/test";

import { nextStepButton } from "./thread-commit-button";

const status = (patch: Partial<ThreadGitStatus>): ThreadGitStatus => ({
  isRepo: true,
  currentBranch: "autopr/t1",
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
  ...patch,
});

const file = { path: "a.ts", indexStatus: " ", workingTreeStatus: "M" };

describe("nextStepButton", () => {
  it("names the outcome of the one-click ship and counts what goes into it", () => {
    expect(nextStepButton("commit_push_create_pr", status({ hasWorkingTreeChanges: true, changedFiles: [file, file] }), "")).toEqual({
      label: "Create PR",
      detail: "2 files",
      tone: "ship",
    });
    expect(nextStepButton("push", status({ aheadCount: 1 }), "")).toMatchObject({ label: "Push to PR", detail: "1 commit" });
    expect(nextStepButton("push", status({ hasUpstream: false, aheadCount: null, aheadOfBaseCount: 4 }), "")).toMatchObject({ label: "Push to PR", detail: undefined });
    expect(nextStepButton("push_create_pr", status({ hasUpstream: false, aheadCount: null, aheadOfBaseCount: 4 }), "")).toMatchObject({ label: "Create PR", detail: "4 commits" });
  });

  it("shows an existing PR quietly and falls back to the resolver label when idle", () => {
    const pullRequest = { number: 231, title: "t", url: "u", state: "open" as const, draft: false };
    expect(nextStepButton("view_pr", status({ pullRequest }), "")).toMatchObject({ label: "PR #231", tone: "quiet" });
    expect(nextStepButton(null, status({}), "No Git changes")).toMatchObject({ label: "No Git changes", tone: "idle" });
  });
});
