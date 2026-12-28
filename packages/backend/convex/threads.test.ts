import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { hashAgentPersistenceToken } from "./lib/agentPersistence";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { withPurgeScheduler } from "./lib/scheduler.test-helper";
import { GIT_MUTATION_LEASE_MS } from "./lib/gitWorkflow";
import { createThreadFeatureBranch, DEFAULT_THREAD_TITLE } from "./lib/threadWorktree";
import { createTurn, listThreadForAgentInternal, patchAssistantInternal } from "./messages";
import {
  beginGitMutation,
  beginGitOperation,
  claimFeatureBranchBeforeCheckout,
  claimThreadMachineDeletionInternal,
  completeGitOperation,
  completeGitOperationPhase,
  completeThreadMachineSetup,
  create,
  createFromGithubPullRequest,
  createSideThread,
  endGitMutation,
  failGitOperation,
  handOverRunFromAgentInternal,
  markRunFinished,
  markSandboxAwakeFromAgentInternal,
  markTaskTurnStartedFromAgent,
  markTaskTurnStartedInternal,
  markRunFinishedFromAgentInternal,
  markRunStarted,
  recordAgentRunIssue,
  recordAgentRunIssueFromAgentInternal,
  recordPullRequestCiOutcome,
  recoverRun,
  releaseGitOperationLease,
  startGitOperationPhase,
  stopActiveTurn,
  removeInternal,
  reserveWorktreeInternal,
  type RunFinishedFromAgent,
  setUnread,
  updateGeneratedFeatureBranch,
} from "./threads";

const markFinished = handlerOf(markRunFinished);
const markAwake = handlerOf(markSandboxAwakeFromAgentInternal);

async function context(threadState: Record<string, unknown> = {}) {
  const tokenHash = await Effect.runPromise(hashAgentPersistenceToken("token"));
  const { db, rows } = fakeDb({
    projects: [{ projectId: "project-1", authorId: "owner", repoName: "app", defaultBranch: "main", sandboxRuntimeStatus: "stopped" }],
    threads: [{
      threadId: "thread-1", projectId: "project-1", authorId: "owner",
      sandboxId: "thread-machine-1", sandboxRuntimeStatus: "stopped",
      ...threadState,
    }],
    messages: [{
      messageId: "assistant-1", threadId: "thread-1", projectId: "project-1", authorId: "owner",
      role: "assistant", agentPersistenceTokenHash: tokenHash,
    }],
  });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };
  return { ctx, rows, tokenHash, project: () => rows("projects")[0]!, thread: () => rows("threads")[0]! };
}

describe("persisted sandbox runtime status around agent runs", () => {
  it("consumes the turn reservation and records activity when the worker starts first on a thread machine", async () => {
    const { ctx, tokenHash, thread } = await context({
      sandboxId: "thread-machine-1",
      run: { status: "queued", assistantMessageId: "assistant-1", expiresAt: Date.now() + 60_000 },
    });
    await handlerOf(markTaskTurnStartedInternal)(ctx, {
      threadId: "thread-1", assistantMessageId: "assistant-1", tokenHash, runId: "run-1", sandboxId: "thread-machine-1",
    });
    expect(thread()).toMatchObject({ run: { status: "running", runId: "run-1", assistantMessageId: "assistant-1" }, sandboxLastActiveAt: expect.any(Number) });
  });

  it("marks the thread machine started once the worker has opened it, never the project", async () => {
    const { ctx, tokenHash, project, thread } = await context();
    await markAwake(ctx, { threadId: "thread-1", tokenHash, assistantMessageId: "assistant-1" });
    expect(thread()).toMatchObject({ sandboxRuntimeStatus: "started", sandboxLastActiveAt: expect.any(Number) });
    expect(project()).toMatchObject({ sandboxRuntimeStatus: "stopped" });
  });

  it("rejects a worker without a valid grant", async () => {
    const { ctx, thread } = await context();
    await expect(markAwake(ctx, { threadId: "thread-1", tokenHash: "wrong", assistantMessageId: "assistant-1" })).rejects.toThrow();
    expect(thread()).toMatchObject({ sandboxRuntimeStatus: "stopped" });
  });
});

describe("Git operation leases", () => {
  it("releases an automatic publish reservation before the workflow starts", async () => {
    const { ctx, thread } = await context({
      gitLease: { operationId: "autopilot-run", action: "commit_push", startedAt: Date.now() },
    });
    await handlerOf(endGitMutation)(ctx, { threadId: "thread-1", mutationId: "autopilot-run" });
    expect(thread().gitLease).toBeUndefined();
  });

  it("only lets the current attempt release a retry's lease", async () => {
    const operation = { threadId: "thread-1", operationId: "autopilot-run" };
    const { ctx, thread } = await context({
      gitLease: { operationId: operation.operationId, action: "commit_push", startedAt: Date.now() },
    });
    const begin = (operationId: string) => handlerOf(beginGitOperation)(ctx, {
      threadId: operation.threadId, projectId: "project-1", operationId, action: "commit_push",
    });
    const release = handlerOf(releaseGitOperationLease);
    const failure = { code: "SETUP", phase: "validate", message: "Setup failed", retryable: true } as const;

    expect(await begin(operation.operationId)).toMatchObject({ acquired: true, operation: { attempt: 1 } });
    await handlerOf(endGitMutation)(ctx, { threadId: operation.threadId, mutationId: operation.operationId });
    expect(thread().gitLease).toMatchObject({ operationId: operation.operationId });
    await handlerOf(failGitOperation)(ctx, {
      ...operation,
      attempt: 1,
      failure,
      result: { phase: failure.phase, status: "failed", startedAt: Date.now(), failure },
    });
    expect(await begin(operation.operationId)).toMatchObject({ acquired: true, operation: { attempt: 2 } });

    await release(ctx, { ...operation, attempt: 1 });
    await handlerOf(endGitMutation)(ctx, { threadId: operation.threadId, mutationId: operation.operationId });
    expect(await begin("other")).toMatchObject({ acquired: false, reason: "conflict" });
    await release(ctx, { ...operation, attempt: 2 });
    expect(await begin("other")).toMatchObject({ acquired: true });
  });

  it("rejects journal writes still in flight when an interrupted attempt is retried", async () => {
    const { ctx, thread } = await context();
    const op = { threadId: "thread-1", operationId: "ship" };
    const first = { ...op, attempt: 1 };
    const begin = () => handlerOf(beginGitOperation)(ctx, { ...op, projectId: "project-1", action: "commit" });
    const stale = { data: { code: "STALE_GIT_ATTEMPT" } };
    await begin();
    await handlerOf(releaseGitOperationLease)(ctx, first);
    await expect(handlerOf(startGitOperationPhase)(ctx, { ...first, phase: "commit" })).rejects.toMatchObject(stale);
    expect(await begin()).toMatchObject({ acquired: true, operation: { attempt: 2 } });

    const failure = { code: "SETUP", phase: "validate", message: "Setup failed", retryable: true } as const;
    await expect(handlerOf(startGitOperationPhase)(ctx, { ...first, phase: "commit" })).rejects.toMatchObject(stale);
    await expect(handlerOf(completeGitOperationPhase)(ctx, {
      ...first, result: { phase: "commit", status: "succeeded", startedAt: Date.now() },
    })).rejects.toMatchObject(stale);
    await expect(handlerOf(failGitOperation)(ctx, {
      ...first, failure, result: { phase: failure.phase, status: "failed", startedAt: Date.now(), failure },
    })).rejects.toMatchObject(stale);
    await expect(handlerOf(completeGitOperation)(ctx, first)).rejects.toMatchObject(stale);

    expect(thread().gitLease).toMatchObject({ operationId: op.operationId });
    await handlerOf(completeGitOperation)(ctx, { ...op, attempt: 2 });
    expect(thread().gitLease).toBeUndefined();
  });
});

describe("generated feature branches", () => {
  it("never gives two threads in a project the same branch", async () => {
    const { ctx, thread } = await context({ worktreeStatus: "ready", featureBranch: "autopr/new-thread-1" });
    await ctx.db.insert("threads", { threadId: "thread-2", projectId: "project-1", authorId: "owner", featureBranch: "autopr/align-ui-with-theme" });
    const rename = (featureBranch: string) =>
      handlerOf(updateGeneratedFeatureBranch)(ctx, { threadId: "thread-1", expectedBranch: thread().featureBranch, featureBranch });

    expect(await rename("autopr/Align-UI-With-Theme")).toBe(false);
    expect(await rename("autopr/align-ui-with-theme-2")).toBe(true);
    expect(thread().featureBranch).toBe("autopr/align-ui-with-theme-2");
  });

  const temporary = createThreadFeatureBranch(DEFAULT_THREAD_TITLE, "thread-1");
  const claim = (ctx: unknown, takenBranches: string[] = []) => handlerOf(claimFeatureBranchBeforeCheckout)(ctx, {
    threadId: "thread-1", preferredBranch: "autopr/faster-startup", takenBranches,
  });

  it("names a branch that is not checked out yet, skipping names on GitHub and in other threads", async () => {
    const { ctx, thread } = await context({ sandboxId: undefined, worktreeStatus: "pending", baseBranch: "main", featureBranch: temporary });
    await ctx.db.insert("threads", { threadId: "thread-2", projectId: "project-1", authorId: "owner", featureBranch: "autopr/faster-startup" });

    expect(await claim(ctx, ["autopr/faster-startup-2"])).toBe("autopr/faster-startup-3");
    expect(await claim(ctx)).toBeNull();
    expect(await handlerOf(reserveWorktreeInternal)(ctx, {
      authorId: "owner", threadId: "thread-1", baseBranch: "main", featureBranch: temporary, attemptId: "a",
    })).toMatchObject({ acquired: true });
    expect(thread()).toMatchObject({ featureBranch: "autopr/faster-startup-3", worktreeStatus: "provisioning" });
  });

  it("makes a checkout that started under the old name rename itself before the thread is ready", async () => {
    const { ctx, thread } = await context({ worktreeStatus: "provisioning", worktreeProvisionAttemptId: "a", featureBranch: temporary });
    const complete = (featureBranch: string) => handlerOf(completeThreadMachineSetup)(ctx, {
      threadId: "thread-1", attemptId: "a", sandboxId: "thread-machine-1", worktreePath: "/home/app", headSha: "abc", featureBranch,
    });
    await claim(ctx);

    expect(await complete(temporary)).toEqual({ status: "renamed", featureBranch: "autopr/faster-startup" });
    expect(thread()).toMatchObject({ worktreeStatus: "provisioning" });
    expect(await complete("autopr/faster-startup")).toEqual({ status: "ready" });
  });

  it("never renames a branch in Convex alone once a machine has checked it out", async () => {
    const { ctx } = await context({ worktreeStatus: "pending", headSha: "abc", featureBranch: temporary });
    expect(await claim(ctx)).toBeNull();
  });
});

describe("starting a thread on a branch", () => {
  const start = async (args: { baseBranch: string; continueOnBranch?: boolean }) => {
    const { ctx, rows } = await context();
    const threadId = await handlerOf(create)(ctx, { projectId: "project-1", title: DEFAULT_THREAD_TITLE, ...args }) as string;
    return { threadId, thread: rows("threads").find((row) => row.threadId === threadId) };
  };

  it("cuts a new branch off the chosen one by default", async () => {
    const { threadId, thread } = await start({ baseBranch: "feat/login" });
    expect(thread).toMatchObject({ baseBranch: "feat/login", featureBranch: createThreadFeatureBranch(DEFAULT_THREAD_TITLE, threadId) });
    expect(thread).not.toHaveProperty("upstreamBranch");
  });

  it("keeps working on the chosen branch and targets the default branch for its pull request", async () => {
    expect((await start({ baseBranch: "feat/login", continueOnBranch: true })).thread)
      .toMatchObject({ baseBranch: "main", featureBranch: "feat/login", upstreamBranch: "origin/feat/login" });
  });

  it("works directly on the default branch when that is the one chosen", async () => {
    expect((await start({ baseBranch: "main", continueOnBranch: true })).thread)
      .toMatchObject({ baseBranch: "main", featureBranch: "main", upstreamBranch: "origin/main" });
  });
});

describe("side threads", () => {
  const createSide = async (ctx: unknown, parentThreadId: string) => String(await handlerOf(createSideThread)(ctx, { parentThreadId }));

  async function sideContext() {
    const tokenHash = await Effect.runPromise(hashAgentPersistenceToken("token"));
    const { db, rows } = fakeDb({
      projects: [{ projectId: "project-1", authorId: "owner" }],
      threads: [{
        threadId: "parent", projectId: "project-1", authorId: "owner", title: "Main",
        sandboxId: "parent-machine", featureBranch: "feature",
        agentProvider: "openai", agentModel: "gpt-5",
      }],
    });
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };
    const thread = (threadId: string) => rows("threads").find((row) => row.threadId === threadId);
    return { ctx, rows, thread, tokenHash };
  }

  it("creates a child without a machine of its own that keeps the parent's model and reuses an unused one", async () => {
    const { ctx, rows, thread } = await sideContext();
    const first = await createSide(ctx, "parent");
    expect(thread(first)).toMatchObject({ parentThreadId: "parent", agentProvider: "openai", agentModel: "gpt-5" });
    expect(thread(first)?.sandboxId).toBeUndefined();
    expect(await createSide(ctx, "parent")).toBe(first);

    await ctx.db.insert("messages", { messageId: "m1", threadId: first, projectId: "project-1", authorId: "owner", role: "user" });
    const second = await createSide(ctx, "parent");
    expect(second).not.toBe(first);
    await expect(handlerOf(createSideThread)(ctx, { parentThreadId: second })).rejects.toThrow();
    expect(rows("threads")).toHaveLength(3);
  });

  it("runs on the parent's machine and refreshes the parent's git status when it finishes", async () => {
    const { ctx, thread, tokenHash } = await sideContext();
    const sideThreadId = await createSide(ctx, "parent");
    await ctx.db.insert("messages", {
      messageId: "assistant-1", threadId: sideThreadId, projectId: "project-1", authorId: "owner",
      role: "assistant", agentPersistenceTokenHash: tokenHash,
    });
    await ctx.db.patch(thread(sideThreadId)!._id, { run: { status: "queued", assistantMessageId: "assistant-1", expiresAt: Date.now() + 60_000 } });

    await handlerOf(markTaskTurnStartedInternal)(ctx, {
      threadId: sideThreadId, assistantMessageId: "assistant-1", tokenHash, runId: "run-1", sandboxId: "parent-machine",
    });
    expect(thread(sideThreadId)).toMatchObject({ run: { status: "running", runId: "run-1", assistantMessageId: "assistant-1" } });

    await markFinished(ctx, { threadId: sideThreadId, runId: "run-1" });
    expect(thread("parent")).toMatchObject({ gitStatusInvalidationReason: "agent_changes" });
    expect(thread(sideThreadId)?.unreadAt).toBeUndefined();
  });

  it("does not start while the parent holds the Git lease or delete the parent machine while it runs", async () => {
    const { ctx, thread, tokenHash } = await sideContext();
    const sideThreadId = await createSide(ctx, "parent");
    const parent = thread("parent")!;
    await handlerOf(createTurn)(ctx, {
      projectId: "project-1", threadId: sideThreadId, userMessage: { messageId: "u1", parts: [] }, assistantMessageId: "a1",
      agentPersistenceTokenHash: tokenHash,
    });
    await ctx.db.patch(thread(sideThreadId)!._id, { run: { status: "queued", assistantMessageId: "a1", expiresAt: Date.now() - 1 } });
    await ctx.db.patch(parent._id, { gitLease: { operationId: "git-1", action: "commit", startedAt: Date.now() } });
    expect(await handlerOf(markRunStarted)(ctx, { threadId: sideThreadId, runId: "run-1", assistantMessageId: "a1" })).toBe(false);
    await handlerOf(markTaskTurnStartedInternal)(ctx, {
      threadId: sideThreadId, runId: "run-1", assistantMessageId: "a1", tokenHash, sandboxId: "parent-machine",
    });
    expect(thread(sideThreadId)).toMatchObject({ run: undefined, lastRun: { issue: { runId: "run-1" } } });
    expect(thread(sideThreadId)?.unreadAt).toBeUndefined();
    expect(parent.gitLease).toMatchObject({ operationId: "git-1" });
    await expect(handlerOf(createTurn)(ctx, {
      projectId: "project-1", threadId: sideThreadId, userMessage: { messageId: "u2", parts: [] }, assistantMessageId: "a2",
    })).rejects.toMatchObject({ data: { code: "GIT_OPERATION_ACTIVE" } });

    await ctx.db.patch(parent._id, { gitLease: undefined });
    await ctx.db.patch(thread(sideThreadId)!._id, { run: { status: "running", runId: "run-1", assistantMessageId: "assistant-1" } });
    expect(await handlerOf(claimThreadMachineDeletionInternal)(ctx, {
      threadId: "parent", sandboxId: "parent-machine", attemptId: "delete-1",
    })).toBe(false);
    await ctx.db.patch(thread(sideThreadId)!._id, { run: undefined });
    expect(await handlerOf(claimThreadMachineDeletionInternal)(ctx, {
      threadId: "parent", sandboxId: "parent-machine", attemptId: "delete-1",
    })).toBe(true);
  });

  it("is deleted with its parent", async () => {
    const { ctx, rows } = await sideContext();
    await createSide(ctx, "parent");
    await handlerOf(removeInternal)(withPurgeScheduler(ctx).ctx, { authorId: "owner", threadId: "parent" });
    expect(rows("threads")).toHaveLength(0);
  });
});

describe("unread threads", () => {
  it("only clears the unread mark the reader saw", async () => {
    const { ctx, thread } = await context({ unreadAt: 200 });
    await handlerOf(setUnread)(ctx, { threadId: "thread-1", unread: false, seenUnreadAt: 100 });
    expect(thread().unreadAt).toBe(200);
    await handlerOf(setUnread)(ctx, { threadId: "thread-1", unread: false, seenUnreadAt: 200 });
    expect(thread().unreadAt).toBeUndefined();
  });
});

describe("indexed API query paths", () => {
  it("reuses existing PR threads and records CI outcomes for direct and gitStatus PR matches", async () => {
    const { db, rows } = fakeDb({
      projects: [{ projectId: "project-1", authorId: "owner", repoName: "app", defaultBranch: "main" }],
      threads: [
        { threadId: "direct-pr", projectId: "project-1", authorId: "owner", pullRequest: { number: 42 } },
        { threadId: "discovered-pr", projectId: "project-1", authorId: "owner", gitStatus: { pullRequest: { number: 42 } } },
        { threadId: "other-pr", projectId: "project-1", authorId: "owner", pullRequest: { number: 99 }, gitStatus: { pullRequest: { number: 42 } } },
      ],
    });
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };

    const reused = await handlerOf(createFromGithubPullRequest)(ctx, {
      projectId: "project-1",
      pullRequest: {
        number: 42,
        title: "Fix",
        author: "octocat",
        state: "open",
        draft: false,
        htmlUrl: "https://github.com/acme/app/pull/42",
        head: { repositoryId: 1, repositoryFullName: "acme/app", cloneUrl: "https://github.com/acme/app.git", branch: "fix", sha: "a".repeat(40), branchAvailable: true, canPush: true },
        base: { repositoryId: 1, repositoryFullName: "acme/app", cloneUrl: "https://github.com/acme/app.git", branch: "main", sha: "b".repeat(40) },
        isFork: false,
      },
    });
    expect(reused).toEqual({ threadId: "direct-pr", reused: true });

    await handlerOf(recordPullRequestCiOutcome)(ctx, {
      projectId: "project-1",
      number: 42,
      checks: { headSha: "c".repeat(40), total: 1, passed: 1, failed: 0, pending: 0, neutral: 0, truncated: false, failedNames: [] },
    });
    const byId = (threadId: string) => rows("threads").find((row) => row.threadId === threadId);
    expect(byId("direct-pr")?.pullRequestCiOutcome).toMatchObject({ number: 42, green: true });
    expect(byId("discovered-pr")?.pullRequestCiOutcome).toMatchObject({ number: 42, green: true });
    expect(byId("other-pr")?.pullRequestCiOutcome).toBeUndefined();
  });
});

describe("turns that outlive their worker", () => {
  const args = { threadId: "thread-1", assistantMessageId: "assistant-1" };

  const expiry = Date.now() + 60_000;
  const reserved = { run: { status: "queued", assistantMessageId: "assistant-1", expiresAt: expiry } };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("records which message a run streams when the run starts", async () => {
    const { ctx, tokenHash, thread } = await context(reserved);
    expect(await handlerOf(markTaskTurnStartedInternal)(ctx, { ...args, tokenHash, runId: "run-1", sandboxId: "thread-machine-1" })).toBe(true);
    expect(thread().run).toEqual({ status: "running", runId: "run-1", assistantMessageId: "assistant-1" });
    expect(await handlerOf(markTaskTurnStartedInternal)(ctx, { ...args, tokenHash, runId: "run-1", sandboxId: "thread-machine-1" })).toBe(true);
  });

  async function expiredTurnUnderGitLease() {
    vi.spyOn(Date, "now").mockReturnValue(expiry);
    const { ctx, thread } = await context({ ...reserved, pilotThreadId: "pilot" });
    expect(await handlerOf(beginGitOperation)(ctx, {
      threadId: args.threadId, projectId: "project-1", operationId: "ship", action: "commit_push_create_pr", requireIdle: true,
    })).toMatchObject({ acquired: true });

    const run = { ...args, runId: "run-1" };
    const start = handlerOf(markTaskTurnStartedInternal);
    return {
      thread,
      serverStart: () => handlerOf(markRunStarted)(ctx, run),
      workerStart: () => handlerOf(markTaskTurnStartedFromAgent)({
        runMutation: (_ref: unknown, turn: Parameters<typeof start>[1]) => start(ctx, turn),
      }, { ...run, persistenceToken: "token", sandboxId: "thread-machine-1" }),
      release: () => ctx.db.patch(thread()._id, { gitLease: undefined }),
    };
  }

  it("refuses a late server start but lets the worker start after Git releases the workspace", async () => {
    const { thread, serverStart, workerStart, release } = await expiredTurnUnderGitLease();
    expect(await serverStart()).toBe(false);
    expect(thread().run).toMatchObject({ status: "queued" });
    expect(thread().gitLease).toMatchObject({ operationId: "ship" });
    await release();
    expect(await workerStart()).toBe(true);
  });

  it("reports the turn that lost its workspace to Git and prevents a late server callback from reviving it", async () => {
    const { thread, serverStart, workerStart, release } = await expiredTurnUnderGitLease();
    await expect(workerStart()).rejects.toMatchObject({ data: { code: "GIT_OPERATION_ACTIVE" } });
    expect(thread().run).toBeUndefined();
    expect(thread().gitLease).toMatchObject({ operationId: "ship" });
    await release();
    expect(await serverStart()).toBe(false);
    expect(thread()).toMatchObject({
      lastRun: { runId: "run-1", issue: { message: expect.stringContaining("Git") } },
      crewReportAt: expect.any(Number),
      unreadAt: expect.any(Number),
    });
  });

  it.each([
    { when: "its reservation is still live", renameAt: expiry - 2, startAt: expiry - 1 },
    { when: "a rename outlasts its reservation", renameAt: expiry - 1, startAt: expiry + 1 },
    { when: "the Git lease has expired", renameAt: expiry, startAt: expiry + GIT_MUTATION_LEASE_MS },
  ])("allows the worker to start when $when", async ({ renameAt, startAt }) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(renameAt);
    const { ctx, tokenHash } = await context(reserved);
    expect(await handlerOf(beginGitMutation)(ctx, { threadId: args.threadId, mutationId: "rename", action: "rename_branch" }))
      .toMatchObject({ acquired: true });
    clock.mockReturnValue(startAt);
    expect(await handlerOf(markTaskTurnStartedInternal)(ctx, { ...args, tokenHash, runId: "run-1", sandboxId: "thread-machine-1" })).toBe(true);
  });

  it("tells a late worker not to run once a newer prompt took or finished the thread, and leaves that turn alone", async () => {
    for (const run of [
      { status: "queued", assistantMessageId: "assistant-2", expiresAt: Date.now() - 1 },
      { status: "running", runId: "run-2", assistantMessageId: "assistant-2" },
      undefined,
    ]) {
      const { ctx, tokenHash, thread } = await context({ run });
      expect(await handlerOf(markTaskTurnStartedInternal)(ctx, { ...args, tokenHash, runId: "run-1", sandboxId: "thread-machine-1" })).toBe(false);
      expect(thread().run).toEqual(run);
    }
  });

  it("moves the run to the worker that takes over, and only from the run that owns the turn", async () => {
    const { ctx, tokenHash, thread } = await context({ run: { status: "running", runId: "run-1", assistantMessageId: "assistant-1" } });
    const handOver = handlerOf(handOverRunFromAgentInternal);
    expect(await handOver(ctx, { ...args, tokenHash, fromRunId: "run-other", toRunId: "run-2" })).toBe(false);
    expect(await handOver(ctx, { ...args, tokenHash, fromRunId: "run-1", toRunId: "run-2" })).toBe(true);
    expect(thread()).toMatchObject({ run: { status: "running", runId: "run-2", assistantMessageId: "assistant-1" } });
    expect(await handOver(ctx, { ...args, tokenHash, fromRunId: "run-1", toRunId: "run-2" })).toBe(true);
  });

  it("lets no worker take over a turn once the user stopped it, whichever run the stop named", async () => {
    const { ctx, tokenHash, thread } = await context({ run: { status: "running", runId: "run-2", assistantMessageId: "assistant-1" } });
    const stop = handlerOf(stopActiveTurn);
    expect(await stop(ctx, { threadId: "thread-1", runId: "run-9", assistantMessageId: "another-reply" })).toBeNull();
    expect(await stop(ctx, { threadId: "thread-1", runId: "run-1", assistantMessageId: "assistant-1" })).toBe("run-2");
    expect(await stop(ctx, { threadId: "thread-1", runId: "run-1", assistantMessageId: "assistant-1" })).toBe("run-2");
    expect(thread().run).toEqual({ status: "running", runId: "run-2", assistantMessageId: "assistant-1", stopped: true });
    expect(await handlerOf(handOverRunFromAgentInternal)(ctx, { ...args, tokenHash, fromRunId: "run-2", toRunId: "run-3" })).toBe(false);
    expect(await handlerOf(recoverRun)(ctx, { threadId: "thread-1", fromRunId: "run-2", toRunId: "run-3" })).toBe(false);
    expect(thread().run).toMatchObject({ runId: "run-2" });
  });

  it.each([
    { state: "is running", run: { status: "running", runId: "run-1", assistantMessageId: "assistant-1" }, answers: [true, true, true] },
    { state: "never started", run: { status: "queued", assistantMessageId: "assistant-1", expiresAt: Date.now() + 60_000 }, answers: [false, true, true] },
    { state: "was stopped", run: { status: "running", runId: "run-1", assistantMessageId: "assistant-1", stopped: true }, answers: [false, true, false] },
    { state: "moved to another worker", run: { status: "running", runId: "run-2", assistantMessageId: "assistant-1" }, answers: [false, false, false] },
    { state: "was replaced by a newer prompt", run: { status: "queued", assistantMessageId: "assistant-2", expiresAt: Date.now() + 60_000 }, answers: [false, false, false] },
  ])("tells the next attempt of a dead run that its turn $state", async ({ run, answers }) => {
    const { ctx, tokenHash } = await context({ run });
    const claim = () => handlerOf(handOverRunFromAgentInternal)(ctx, { ...args, tokenHash, fromRunId: "run-1", toRunId: "run-1" });
    const start = () => handlerOf(markTaskTurnStartedInternal)(ctx, { ...args, tokenHash, runId: "run-1" });
    expect([await claim(), await start(), await claim()]).toEqual(answers);
  });

  it("gives the turn of a dead worker to one replacement when its next attempt and an open page both start one", async () => {
    const { ctx, tokenHash, thread } = await context({ run: { status: "running", runId: "run-1", assistantMessageId: "assistant-1" } });
    const claim = (fromRunId: string, toRunId: string) => handlerOf(handOverRunFromAgentInternal)(ctx, { ...args, tokenHash, fromRunId, toRunId });
    expect(await claim("run-1", "run-attempt")).toBe(true);
    expect(await handlerOf(recoverRun)(ctx, { threadId: "thread-1", fromRunId: "run-1", toRunId: "run-page" })).toBe(false);
    expect(await claim("run-1", "run-page")).toBe(false);
    expect(await claim("run-1", "run-attempt")).toBe(true);
    await handlerOf(recordAgentRunIssueFromAgentInternal)(ctx, { ...args, tokenHash, issue: { runId: "run-1", message: "Late", occurredAt: 1 } });
    expect(thread().run).toMatchObject({ status: "running", runId: "run-attempt" });
    expect(thread().lastRun).toBeUndefined();
  });

  it.each(["before", "after"])("keeps a worker error as a diagnostic %s cancellation settles a stopped run", async (when) => {
    const issue = { runId: "run-1", message: "Model error", errorStack: "stack", occurredAt: 1 };
    const { ctx, tokenHash, thread, rows } = await context({
      run: { status: "running", runId: issue.runId, assistantMessageId: args.assistantMessageId },
    });
    expect(await handlerOf(stopActiveTurn)(ctx, { ...args, runId: issue.runId })).toBe(issue.runId);
    if (when === "after") {
      await markFinished(ctx, { threadId: args.threadId, runId: issue.runId, cancelledAssistantMessageId: args.assistantMessageId });
    }
    await handlerOf(recordAgentRunIssueFromAgentInternal)(ctx, { ...args, tokenHash, issue });
    expect(thread().run).toBeUndefined();
    expect(rows("messages")[0]!.agentPersistenceTokenHash).toBeUndefined();
    expect(thread().lastRun).toEqual({ runId: issue.runId, stop: { diagnostic: issue } });

    await handlerOf(recordAgentRunIssue)(ctx, { ...args, issue: { ...issue, message: "Trigger failure" } });
    expect(thread().lastRun).toEqual({ runId: issue.runId, stop: { diagnostic: issue } });
  });

  it("keeps a failed Pilot wake visible when a stopped worker reports late", async () => {
    const runId = "run-1";
    const { ctx, tokenHash, thread } = await context({
      run: { status: "running", runId, assistantMessageId: args.assistantMessageId, stopped: true },
    });
    await markFinished(ctx, { threadId: args.threadId, runId, cancelledAssistantMessageId: args.assistantMessageId });
    const issue = { runId: "pilot-wake-1", message: "Pilot wake failed", occurredAt: 1 };
    await handlerOf(recordAgentRunIssue)(ctx, { threadId: args.threadId, issue, neverLaunched: true });
    const diagnostic = { runId, message: "Model error", occurredAt: 2 };
    await handlerOf(recordAgentRunIssueFromAgentInternal)(ctx, { ...args, tokenHash, issue: diagnostic });
    expect(thread().lastRun).toEqual({ runId, issue, stop: { diagnostic } });
  });

  it("keeps the worker error when the failure settles before Stop", async () => {
    const issue = { runId: "run-1", message: "Model error", errorStack: "stack", occurredAt: 1 };
    const { ctx, tokenHash, thread } = await context({
      run: { status: "running", runId: issue.runId, assistantMessageId: args.assistantMessageId },
    });
    await handlerOf(recordAgentRunIssueFromAgentInternal)(ctx, { ...args, tokenHash, issue });
    expect(await handlerOf(stopActiveTurn)(ctx, { ...args, runId: issue.runId })).toBeNull();
    expect(thread().lastRun).toEqual({ runId: issue.runId, issue });
  });

  it("keeps the last failure on show until a new run starts", async () => {
    const issue = { runId: "run-2", message: "Failed", occurredAt: 1 };
    const { ctx, tokenHash, thread } = await context({ ...reserved, lastRun: { runId: "run-2", issue } });
    await markFinished(ctx, { threadId: "thread-1", runId: "run-1" });
    expect(thread().lastRun).toEqual({ runId: "run-2", issue });
    await handlerOf(markTaskTurnStartedInternal)(ctx, { ...args, tokenHash, runId: "run-3", sandboxId: "thread-machine-1" });
    expect(thread().lastRun).toEqual({ runId: "run-2" });
  });

  it("does not revive a run that already finished, and forgets the turn when it ends", async () => {
    const { ctx, thread } = await context({ run: { status: "running", runId: "run-1", assistantMessageId: "assistant-1" } });
    await markFinished(ctx, { threadId: "thread-1", runId: "run-1" });
    expect(thread().run).toBeUndefined();
    expect(await handlerOf(recoverRun)(ctx, { threadId: "thread-1", fromRunId: "run-1", toRunId: "run-2" })).toBe(false);
    expect(thread()).toMatchObject({ run: undefined, lastRun: { runId: "run-1" } });
  });
});

describe("a run that is ended more than once", () => {
  const agent = { threadId: "thread-1", assistantMessageId: "assistant-1" };
  const running = { run: { status: "running", runId: "run-1", assistantMessageId: "assistant-1" } };
  type Ended = Awaited<ReturnType<typeof context>>;
  const byClient = ({ ctx }: Ended) => markFinished(ctx, { threadId: "thread-1", runId: "run-1" });
  const byCancellingClient = ({ ctx }: Ended) =>
    markFinished(ctx, { threadId: "thread-1", runId: "run-1", cancelledAssistantMessageId: "assistant-1" });
  const byWorker = (outcome: string) => ({ ctx, tokenHash }: Ended) =>
    handlerOf(markRunFinishedFromAgentInternal)(ctx, { ...agent, tokenHash, runId: "run-1", outcome });
  const byFailedWorker = ({ ctx, tokenHash }: Ended) =>
    handlerOf(recordAgentRunIssueFromAgentInternal)(ctx, { ...agent, tokenHash, issue: { runId: "run-1", message: "Model error", occurredAt: 1 } });
  const forgetTimes = ({ ctx, thread }: Ended) =>
    ctx.db.patch(thread()._id, { gitStatusInvalidatedAt: 1, updatedAt: 1, unreadAt: undefined });

  it("marks the thread unread and refreshes its Git status when only a client ends it", async () => {
    const ended = await context(running);
    await byClient(ended);
    expect(ended.thread()).toMatchObject({
      run: undefined, lastRun: { runId: "run-1" }, unreadAt: expect.any(Number), gitStatusInvalidatedAt: expect.any(Number),
    });
  });

  it.each([
    ["the worker after a client", byClient, byWorker("succeeded")],
    ["a client after the worker", byWorker("succeeded"), byClient],
    ["another client", byClient, byClient],
  ])("leaves the thread alone when it is ended again by %s", async (_, first, second) => {
    const ended = await context(running);
    await first(ended);
    await forgetTimes(ended);
    const before = structuredClone(ended.thread());
    await second(ended);
    expect(ended.thread()).toEqual(before);
    if (second !== byClient) expect(ended.rows("messages")[0]!.agentPersistenceTokenHash).toBeUndefined();
  });

  it("leaves the parent's Git status alone when a side thread's run is ended again", async () => {
    const ended = await context({ ...running, parentThreadId: "parent" });
    await ended.ctx.db.insert("threads", { threadId: "parent", projectId: "project-1", authorId: "owner" });
    const parent = () => ended.rows("threads")[1]!;
    await byClient(ended);
    expect(parent()).toMatchObject({ gitStatusInvalidatedAt: expect.any(Number) });
    await ended.ctx.db.patch(parent()._id, { gitStatusInvalidatedAt: 1 });
    await byWorker("succeeded")(ended);
    expect(parent()).toMatchObject({ gitStatusInvalidatedAt: 1 });
  });

  it.each([
    ["the worker reports a cancellation", byWorker("cancelled")],
    ["a client reports a cancellation", byCancellingClient],
    ["the worker reports a failure", byFailedWorker],
  ])("still refreshes the Git status when %s after a client ended it", async (_, second) => {
    const ended = await context(running);
    await byClient(ended);
    await forgetTimes(ended);
    await second(ended);
    expect(ended.thread().gitStatusInvalidatedAt).toBeGreaterThan(1);
  });
});

describe("a run that reports after a newer run ended", () => {
  const issue = { runId: "run-old", message: "The old worker failed", occurredAt: 1 };
  const agent = { threadId: "thread-1", assistantMessageId: "assistant-1" };
  type Ctx = Awaited<ReturnType<typeof context>>["ctx"];
  const late: Array<[string, (ctx: Ctx, tokenHash: string) => unknown]> = [
    ["a client finishing it", (ctx) => markFinished(ctx, { threadId: "thread-1", runId: "run-old" })],
    ["a client cancelling it", (ctx) => markFinished(ctx, { threadId: "thread-1", runId: "run-old", cancelledAssistantMessageId: "assistant-1" })],
    ["a client failing it", (ctx) => handlerOf(recordAgentRunIssue)(ctx, { threadId: "thread-1", issue, assistantMessageId: "assistant-1" })],
    ["a client failing it without knowing its reply", (ctx) => handlerOf(recordAgentRunIssue)(ctx, { threadId: "thread-1", issue })],
    ["its worker finishing it", async (ctx, tokenHash) =>
      ((await handlerOf(markRunFinishedFromAgentInternal)(ctx, { ...agent, tokenHash, runId: "run-old", outcome: "succeeded" })) as RunFinishedFromAgent).autopilot],
    ["its worker failing it", async (ctx, tokenHash) =>
      ((await handlerOf(recordAgentRunIssueFromAgentInternal)(ctx, { ...agent, tokenHash, issue })) as RunFinishedFromAgent).autopilot],
  ];

  it.each(late.flatMap(([name, report]) => [
    { name, report, when: "while the thread is idle", run: undefined },
    { name, report, when: "while the next turn is starting", run: { status: "queued", assistantMessageId: "assistant-3", expiresAt: Date.now() + 60_000 } },
  ]))("changes nothing: $name $when", async ({ report, run }) => {
    const { ctx, tokenHash, thread } = await context({ pilotThreadId: "pilot-1" });
    for (const [runId, assistantMessageId] of [["run-old", "assistant-1"], ["run-new", "assistant-2"]] as const) {
      await ctx.db.patch(thread()._id, { run: { status: "queued", assistantMessageId, expiresAt: Date.now() + 60_000 } });
      await handlerOf(markRunStarted)(ctx, { threadId: "thread-1", runId, assistantMessageId });
      await markFinished(ctx, { threadId: "thread-1", runId });
    }
    await ctx.db.patch(thread()._id, { crewReportAt: undefined, run });
    const before = structuredClone(thread());
    expect(before).toMatchObject({ lastRun: { runId: "run-new" } });

    expect(await report(ctx, tokenHash)).toBeNull();
    expect(thread()).toEqual(before);
  });

  it("is told apart from a run that failed before its start was recorded", async () => {
    const { ctx, thread } = await context({
      lastRun: { runId: "run-new" }, run: { status: "queued", assistantMessageId: "assistant-3", expiresAt: Date.now() + 60_000 },
    });
    await handlerOf(recordAgentRunIssue)(ctx, { threadId: "thread-1", issue: { ...issue, runId: "run-3" }, assistantMessageId: "assistant-3" });
    expect(thread()).toMatchObject({ run: undefined, lastRun: { runId: "run-3", issue: { runId: "run-3" } } });
  });

  it("is told apart from a turn that could not launch a run", async () => {
    const { ctx, thread } = await context({ lastRun: { runId: "run-new" } });
    await handlerOf(recordAgentRunIssue)(ctx, { threadId: "thread-1", issue: { ...issue, runId: "pilot-wake-1" }, neverLaunched: true });
    expect(thread()).toMatchObject({ lastRun: { runId: "run-new", issue: { runId: "pilot-wake-1" } } });
  });
});

describe("the history a running turn may read", () => {
  const seed = async (side: Record<string, unknown> = { run: { status: "running", runId: "run-1", assistantMessageId: "side-reply" } }) => {
    const tokenHash = await Effect.runPromise(hashAgentPersistenceToken("token"));
    const thread = (threadId: string, extra: Record<string, unknown> = {}) =>
      ({ threadId, projectId: "project-1", authorId: "owner", title: threadId, ...extra });
    const said = (threadId: string, messageId: string, extra: Record<string, unknown> = {}) =>
      ({ messageId, threadId, projectId: "project-1", authorId: "owner", role: "user", parts: [], ...extra });
    const { db } = fakeDb({
      threads: [
        thread("main"),
        thread("side", { parentThreadId: "main", ...side }),
        thread("sibling", { parentThreadId: "main" }),
        thread("unrelated"),
        thread("stranger", { authorId: "someone-else" }),
      ],
      messages: [
        said("main", "main-1"),
        said("main", "main-2"),
        said("main", "main-3"),
        said("side", "side-1"),
        said("side", "side-reply", { role: "assistant", agentPersistenceTokenHash: tokenHash }),
        said("sibling", "sibling-1"),
        said("unrelated", "unrelated-1"),
        said("stranger", "stranger-1", { authorId: "someone-else" }),
      ],
    });
    const read = (target: { targetThreadId?: string; limit?: number; skip?: number } = {}, hash = tokenHash) =>
      handlerOf(listThreadForAgentInternal)({ db }, { threadId: "side", assistantMessageId: "side-reply", tokenHash: hash, limit: 10, ...target });
    return { read };
  };
  const page = (found: unknown) => {
    const history = found as { older: boolean; messages: Array<{ messageId: string }> } | null;
    return history && { ids: history.messages.map((message) => message.messageId), older: history.older };
  };

  it("is its own thread, the main thread and that thread's side threads, and nothing else", async () => {
    const { read } = await seed();
    expect(page(await read())).toEqual({ ids: ["side-1", "side-reply"], older: false });
    expect(page(await read({ targetThreadId: "main" }))?.ids).toEqual(["main-1", "main-2", "main-3"]);
    expect(page(await read({ targetThreadId: "sibling" }))?.ids).toEqual(["sibling-1"]);
    expect(await read({ targetThreadId: "unrelated" })).toBeNull();
    expect(await read({ targetThreadId: "stranger" })).toBeNull();
    expect(await read({ targetThreadId: "missing" })).toBeNull();
  });

  it("is read a page at a time, newest first, so a long thread never comes back whole", async () => {
    const { read } = await seed();
    expect(page(await read({ targetThreadId: "main", limit: 2 }))).toEqual({ ids: ["main-2", "main-3"], older: true });
    expect(page(await read({ targetThreadId: "main", limit: 2, skip: 2 }))).toEqual({ ids: ["main-1"], older: false });
  });

  it("needs the grant of the turn the thread is running now", async () => {
    await expect((await seed()).read({}, "forged")).rejects.toThrow();
    expect(await (await seed({})).read()).toBeNull();
    expect(await (await seed({ run: { status: "running", runId: "run-2", assistantMessageId: "a-later-reply" } })).read()).toBeNull();
  });
});

describe("progress saves during a turn", () => {
  const save = (ctx: Awaited<ReturnType<typeof context>>["ctx"], tokenHash: string) =>
    handlerOf(patchAssistantInternal)(ctx, {
      authorId: "owner", threadId: "thread-1", assistantMessageId: "assistant-1", base: [], parts: [{ type: "text", text: "hi" }], agentPersistenceTokenHash: tokenHash,
    });

  it("leave the thread untouched while its run is live, so thread lists are not resent", async () => {
    const { ctx, tokenHash, thread } = await context({ updatedAt: 100, run: { status: "running", runId: "run-1", assistantMessageId: "assistant-1" } });
    await save(ctx, tokenHash);
    expect(thread().updatedAt).toBe(100);
  });

  it("still mark the thread updated once no run is live", async () => {
    const { ctx, tokenHash, thread } = await context({ updatedAt: 100 });
    await save(ctx, tokenHash);
    expect(thread().updatedAt).toBeGreaterThan(100);
  });
});
