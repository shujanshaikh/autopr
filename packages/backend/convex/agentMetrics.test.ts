import { describe, expect, it, vi } from "vite-plus/test";

import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { recordPullRequestCiOutcome, updateGitStatus } from "./threads";

const recordCi = handlerOf(recordPullRequestCiOutcome);
const updateStatus = handlerOf(updateGitStatus);

const owner = { authorId: "owner", projectId: "project-1", threadId: "thread-1" };

const checks = (failed: number, pending = 0, headSha = "abc") => ({
  headSha, total: 3, passed: 3 - failed - pending, failed, pending, neutral: 0, truncated: false, failedNames: [],
});

function context() {
  const { db, rows } = fakeDb({
    projects: [{ projectId: "project-1", authorId: "owner" }],
    threads: [{ ...owner, pullRequest: { number: 7 } }],
  });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };
  return { ctx, rows };
}

describe("agent run metrics", () => {
  it("ignores the CI result of a project that was deleted", async () => {
    const { ctx, rows } = context();
    await ctx.db.delete(rows("projects")[0]!._id);
    await recordCi(ctx, { projectId: "project-1", number: 7, checks: checks(0) });
    expect(rows("threads")[0]?.pullRequestCiOutcome).toBeUndefined();
  });

  it("keeps the GitHub-verified CI result when git status refreshes, stale or empty", async () => {
    const { ctx, rows } = context();
    const status = (pullRequest?: object) => ({
      isRepo: true, detachedHead: false, baseBranch: "main", hasWorkingTreeChanges: false, changedFiles: [],
      changedFilesTruncated: false, hasRemote: true, hasUpstream: true, remoteStatus: "available" as const,
      aheadCount: 0, behindCount: 0, aheadOfBaseCount: 0, diverged: false, kind: "synchronized" as const, checkedAt: 1,
      ...(pullRequest ? { pullRequest } : {}),
    });
    const pullRequest = (state: "open" | "merged", prChecks?: object) => ({
      number: 7, title: "t", url: "u", state, draft: false, headSha: "abc", ...(prChecks ? { checks: prChecks } : {}),
    });
    await recordCi(ctx, { projectId: "project-1", number: 7, checks: checks(0) });
    await updateStatus(ctx, { threadId: "thread-1", status: status(pullRequest("open", checks(1))) });
    expect(rows("threads")[0]?.pullRequestCiOutcome).toMatchObject({ number: 7, green: true });
    await updateStatus(ctx, { threadId: "thread-1", status: status(pullRequest("merged")) });
    expect(rows("threads")[0]?.pullRequestCiOutcome).toMatchObject({ number: 7, green: true });
  });

  it("leaves the thread untouched when a git status refresh finds nothing new", async () => {
    const { ctx, rows } = context();
    const patch = vi.spyOn(ctx.db, "patch");
    const status = (checkedAt: number, aheadCount = 0) => ({
      isRepo: true, detachedHead: false, baseBranch: "main", hasWorkingTreeChanges: true,
      changedFiles: [{ path: "src/app.ts", indexStatus: " ", workingTreeStatus: "M", additions: 2, deletions: 1 }],
      changedFilesTruncated: false, hasRemote: true, hasUpstream: true, remoteStatus: "available" as const,
      aheadCount, behindCount: 0, aheadOfBaseCount: aheadCount, diverged: false, kind: "uncommitted" as const, checkedAt, remoteCheckedAt: checkedAt,
    });
    const thread = () => rows("threads")[0] as { gitStatus?: { checkedAt: number }; gitStatusInvalidatedAt?: number };

    await updateStatus(ctx, { threadId: "thread-1", status: status(1) });
    await updateStatus(ctx, { threadId: "thread-1", status: status(2) });
    expect(patch).toHaveBeenCalledTimes(1);
    expect(thread().gitStatus?.checkedAt).toBe(1);

    await updateStatus(ctx, { threadId: "thread-1", status: status(3, 1) });
    expect(patch).toHaveBeenCalledTimes(2);

    thread().gitStatusInvalidatedAt = 4;
    await updateStatus(ctx, { threadId: "thread-1", status: status(5, 1) });
    expect(patch).toHaveBeenCalledTimes(3);
    expect(thread().gitStatus?.checkedAt).toBe(5);
  });
});
