import { describe, expect, it } from "vite-plus/test";

import type { Doc } from "../_generated/dataModel";
import { listByProject, listForSidebar } from "../threads";
import { fakeDb, handlerOf } from "./fakeDb.test-helper";
import { pullRequestSignal, threadActivity } from "./threadListRow";

type SignalInput = Parameters<typeof pullRequestSignal>[0];

describe("pullRequestSignal", () => {
  const checks = (counts: Partial<{ total: number; passed: number; failed: number; pending: number; truncated: boolean }>) => ({
    headSha: "a", neutral: 0, failedNames: [], total: 3, passed: 0, failed: 0, pending: 0, truncated: false, ...counts,
  });
  const openPullRequest = (summary?: ReturnType<typeof checks>, draft = false) => ({
    gitStatus: { checkedAt: 100, pullRequest: { state: "open", draft, checks: summary } },
  }) as SignalInput;

  it("reports failing, pending, and ready pull requests", () => {
    expect(pullRequestSignal(openPullRequest(checks({ failed: 1 })))).toBe("failing");
    expect(pullRequestSignal(openPullRequest(checks({ pending: 1 })))).toBe("checks");
    expect(pullRequestSignal(openPullRequest(checks({ passed: 3 })))).toBe("ready");
  });

  it("stays quiet when the result is unknown, partial, stale, or not mergeable work", () => {
    expect(pullRequestSignal(openPullRequest(checks({ passed: 3 }), true))).toBeUndefined();
    expect(pullRequestSignal(openPullRequest())).toBeUndefined();
    expect(pullRequestSignal(openPullRequest(checks({ total: 0 })))).toBeUndefined();
    expect(pullRequestSignal(openPullRequest(checks({ passed: 0 })))).toBeUndefined();
    expect(pullRequestSignal(openPullRequest(checks({ passed: 2, truncated: true })))).toBeUndefined();
    expect(pullRequestSignal({ ...openPullRequest(checks({ failed: 1 })), pullRequest: { number: 1, url: "", branch: "", imported: { state: "merged" } } } as SignalInput)).toBeUndefined();
    expect(pullRequestSignal({ ...openPullRequest(checks({ passed: 3 })), gitStatusInvalidatedAt: 200 })).toBeUndefined();
    expect(pullRequestSignal({})).toBeUndefined();
  });
});

describe("threadActivity", () => {
  type ActivityInput = Parameters<typeof threadActivity>[0];
  it("ranks a live run over a failed run over autopilot state", () => {
    const failed = { lastRun: { runId: "r", issue: { message: "boom" } } } as ActivityInput;
    expect(threadActivity({ ...failed, run: { status: "running", runId: "r2", assistantMessageId: "m" } })).toBe("working");
    expect(threadActivity(failed)).toBe("failed");
    expect(threadActivity({ autopilot: { enabled: true, needsUser: true } } as ActivityInput)).toBe("needs_you");
    expect(threadActivity({ autopilot: { enabled: true, readiness: { status: "waiting", reason: "checks" } } } as ActivityInput)).toBe("waiting");
    expect(threadActivity({ autopilot: { enabled: false, needsUser: true } } as ActivityInput)).toBe("idle");
  });
});

const fullThread = {
  threadId: "thread-1",
  projectId: "project-1",
  authorId: "owner",
  title: "Fix login",
  createdAt: 1,
  updatedAt: 2,
  pinnedAt: 3,
  agentProvider: "anthropic",
  agentModel: "claude-opus-5-5",
  agentSettings: { model: "x" },
  baseBranch: "main",
  featureBranch: "autopr/fix-login",
  worktreePath: "/work/thread-1",
  worktreeStatus: "ready",
  sandboxId: "sandbox-1",
  sandboxEnvironmentVariables: [{ envName: "TOKEN", updatedAt: 1 }],
  lastRun: { runId: "run-1", issue: { message: "boom", errorStack: "x".repeat(2_000) } },
  pullRequest: {
    number: 7,
    url: "https://github.com/acme/app/pull/7",
    branch: "autopr/fix-login",
    imported: { title: "Fix login", state: "open", draft: false, headRepository: "acme/app", headCloneUrl: "", headBranch: "", headSha: "", headCanPush: true, baseRepository: "acme/app", isFork: false },
  },
  autopilot: { enabled: true, pullRequestKey: "k", handledWakeKeys: ["a", "b"], feedbackCursor: "c", turns: 1, automaticTurns: 0, updatedAt: 1, needsUser: true },
  gitStatus: { checkedAt: 5, changedFiles: [{ path: "a.ts" }], pullRequest: { state: "open", draft: false, checks: { total: 1, passed: 0, failed: 1, pending: 0, truncated: false } } },
  pilotThreadId: "pilot-1",
} as unknown as Doc<"threads">;

const sidebarRow = {
  threadId: "thread-1",
  projectId: "project-1",
  title: "Fix login",
  createdAt: 1,
  updatedAt: 2,
  activity: "failed",
  pullRequestSignal: "failing",
  pinnedAt: 3,
  agentProvider: "anthropic",
  baseBranch: "main",
  featureBranch: "autopr/fix-login",
  worktreeStatus: "ready",
  pullRequest: { number: 7, url: "https://github.com/acme/app/pull/7", imported: { state: "open", draft: false } },
  autopilot: { enabled: true, needsUser: true },
  pilotThreadId: "pilot-1",
};

function context() {
  const { db } = fakeDb({
    projects: [{ projectId: "project-1", authorId: "owner" }],
    threads: [fullThread, { ...fullThread, threadId: "side-1", parentThreadId: "thread-1" }],
    messages: [{ messageId: "m-1", threadId: "thread-1", authorId: "owner" }],
  });
  return { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };
}

const defined = (rows: unknown) => JSON.parse(JSON.stringify(rows)) as unknown;

describe("thread list queries", () => {
  it("sends the sidebar only the fields its rows show", async () => {
    const rows = await handlerOf(listForSidebar)(context(), { settledBefore: 0 });
    expect(defined(rows)).toEqual([sidebarRow]);
  });

  it("sends the project thread list the same row plus whether the thread has messages", async () => {
    const rows = await handlerOf(listByProject)(context(), { projectId: "project-1" });
    expect(defined(rows)).toEqual([{ ...sidebarRow, hasMessages: true }]);
  });
});
