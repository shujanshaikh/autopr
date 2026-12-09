import { describe, expect, it } from "vite-plus/test";

import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { retireFlatFields } from "./migrations";

async function runToEnd(seed: Parameters<typeof fakeDb>[0]) {
  const { db, rows } = fakeDb(seed);
  const queue: Array<Record<string, unknown>> = [{}];
  const ctx = { db, scheduler: { runAfter: async (_delay: number, _ref: unknown, args: Record<string, unknown>) => void queue.push(args) } };
  let calls = 0;
  for (let args = queue.shift(); args; args = queue.shift()) {
    await handlerOf(retireFlatFields)(ctx, args);
    calls += 1;
  }
  return { rows, calls };
}

const stripped = (value: unknown): unknown =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter(([key, entry]) => !key.startsWith("_") && entry !== undefined).map(([key, entry]) => [key, stripped(entry)]))
    : value;

async function migrated(thread: Record<string, unknown>) {
  const { rows } = await runToEnd({ threads: [thread] });
  return stripped(rows("threads")[0]);
}

describe("retireFlatFields", () => {
  it("keeps a turn that is running and how the last one ended", async () => {
    const issue = { runId: "run-1", message: "Failed", occurredAt: 1 };
    expect(await migrated({
      currentRunId: "run-2", currentRunTransport: "task", isLive: true, activeTurn: { runId: "run-2", assistantMessageId: "reply-2" },
      lastFinishedRunId: "run-1", agentRunIssue: issue,
    })).toEqual({
      run: { status: "running", runId: "run-2", assistantMessageId: "reply-2" },
      lastRun: { runId: "run-1", issue },
    });
  });

  it("keeps a turn that is still queued and drops one whose reservation ran out", async () => {
    const expiresAt = Date.now() + 60_000;
    expect(await migrated({ isLive: false, runReservation: { assistantMessageId: "reply", expiresAt } }))
      .toEqual({ run: { status: "queued", assistantMessageId: "reply", expiresAt } });
    expect(await migrated({ isLive: false, runReservation: { assistantMessageId: "reply", expiresAt: 1 } })).toEqual({});
  });

  it("does not bring back a turn the new fields already say is over", async () => {
    expect(await migrated({
      currentRunId: "run-1", isLive: true, activeTurn: { runId: "run-1", assistantMessageId: "reply" }, lastRun: { runId: "run-1" },
    })).toEqual({ lastRun: { runId: "run-1" } });
  });

  it("groups a pull request Autopr opened and one the user imported, and lets a Git lease go", async () => {
    const created = { pullRequestNumber: 7, pullRequestUrl: "https://github.com/a/b/pull/7", pullRequestBranch: "fix", pullRequestStatus: "created" };
    expect(await migrated({ ...created, gitMutationId: "op", gitMutationAction: "push", gitMutationStartedAt: 5 })).toEqual({
      pullRequest: { number: 7, url: "https://github.com/a/b/pull/7", branch: "fix" },
    });
    expect(await migrated({
      ...created,
      githubPullRequestTitle: "Fix", githubPullRequestAuthor: "octocat", githubPullRequestState: "open", githubPullRequestDraft: true,
      githubPullRequestHeadRepository: "fork/b", githubPullRequestHeadCloneUrl: "https://github.com/fork/b.git", githubPullRequestHeadBranch: "fix",
      githubPullRequestHeadSha: "abc", githubPullRequestHeadCanPush: true, githubPullRequestBaseRepository: "a/b", githubPullRequestIsFork: true,
    })).toEqual({
      pullRequest: {
        number: 7, url: "https://github.com/a/b/pull/7", branch: "fix",
        imported: {
          title: "Fix", state: "open", draft: true, headRepository: "fork/b", headCloneUrl: "https://github.com/fork/b.git",
          headBranch: "fix", headSha: "abc", headCanPush: true, baseRepository: "a/b", isFork: true,
        },
      },
    });
  });

  it("walks every table a page at a time and leaves current rows untouched", async () => {
    const threads = Array.from({ length: 60 }, (_, index) => ({ threadId: `t-${index}` }));
    const { rows, calls } = await runToEnd({
      threads,
      projects: [{ projectId: "p", branchSwitchStatus: "idle" }],
      sandboxCosts: [{ sandboxId: "s", currency: "USD" }],
      userSettings: [{ authorId: "owner", demoRecordingExperimentEnabled: true }],
    });
    expect(calls).toBe(6);
    expect(rows("threads").map(stripped)).toEqual(threads);
    expect(stripped(rows("projects")[0])).toEqual({ projectId: "p" });
    expect(stripped(rows("sandboxCosts")[0])).toEqual({ sandboxId: "s" });
    expect(stripped(rows("userSettings")[0])).toEqual({ authorId: "owner" });
  });
});
