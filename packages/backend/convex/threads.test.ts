import { describe, expect, it } from "vite-plus/test";

import { hashAgentPersistenceToken } from "./lib/agentPersistence";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { createTurn, getFirstUserMessageForTitle } from "./messages";
import {
  claimThreadMachineDeletionInternal,
  create,
  createFromGithubPullRequest,
  createSideThread,
  handOverRunFromAgentInternal,
  listByProject,
  listFeatureBranchesByProject,
  listForSidebar,
  listSideThreads,
  markRunFinished,
  markRunStarted,
  markSandboxAwakeFromAgentInternal,
  markTaskTurnStartedInternal,
  mcpThread,
  recordHarnessPromptFromAgentInternal,
  recordPullRequestCiOutcome,
  recoverHarnessRun,
  registerMcpTokenFromAgentInternal,
  removeInternal,
  setUnread,
  updateGeneratedFeatureBranch,
} from "./threads";

const markTaskStarted = handlerOf(markRunStarted);
const markFinished = handlerOf(markRunFinished);
const markAwake = handlerOf(markSandboxAwakeFromAgentInternal);

async function context(threadState: Record<string, unknown> = {}) {
  const tokenHash = await hashAgentPersistenceToken("token");
  const { db, rows } = fakeDb({
    projects: [{ projectId: "project-1", authorId: "owner", repoName: "app", defaultBranch: "main", sandboxRuntimeStatus: "stopped" }],
    threads: [{
      threadId: "thread-1", projectId: "project-1", authorId: "owner",
      workspaceMode: "worktree", sandboxId: "thread-machine-1", sandboxRuntimeStatus: "stopped",
      agentSessionPersistenceTokenHashes: [tokenHash],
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
      workspaceMode: "worktree",
      sandboxId: "thread-machine-1",
      runReservation: { assistantMessageId: "assistant-1", expiresAt: Date.now() + 60_000 },
    });
    await handlerOf(markTaskTurnStartedInternal)(ctx, {
      threadId: "thread-1", assistantMessageId: "assistant-1", tokenHash, runId: "run-1", sandboxId: "thread-machine-1",
    });
    expect(thread()).toMatchObject({ currentRunId: "run-1", isLive: true, sandboxLastActiveAt: expect.any(Number) });
    expect(thread().runReservation).toBeUndefined();
  });

  it("leaves a sleeping sandbox stopped when a queued run starts and is cancelled before the worker opens it", async () => {
    const { ctx, thread } = await context();
    await markTaskStarted(ctx, { threadId: "thread-1", runId: "run-1" });
    await markFinished(ctx, { threadId: "thread-1", runId: "run-1" });
    expect(thread()).toMatchObject({ sandboxRuntimeStatus: "stopped" });
  });

  it("marks the thread machine started once a task or session worker has opened it, never the project", async () => {
    for (const assistantMessageId of ["assistant-1", undefined]) {
      const { ctx, tokenHash, project, thread } = await context();
      await markAwake(ctx, { threadId: "thread-1", tokenHash, assistantMessageId });
      expect(thread()).toMatchObject({ sandboxRuntimeStatus: "started", sandboxLastActiveAt: expect.any(Number) });
      expect(project()).toMatchObject({ sandboxRuntimeStatus: "stopped" });
    }
  });

  it("rejects a worker without a valid grant", async () => {
    const { ctx, thread } = await context();
    await expect(markAwake(ctx, { threadId: "thread-1", tokenHash: "wrong" })).rejects.toThrow();
    expect(thread()).toMatchObject({ sandboxRuntimeStatus: "stopped" });
  });
});

describe("thread creation", () => {
  it("gives every new thread its own pending feature branch without needing a project VM", async () => {
    const { ctx, rows } = await context();
    const threadId = String(await handlerOf(create)(ctx, { projectId: "project-1", title: "Fix login" }));
    const created = rows("threads").find((row) => row.threadId === threadId);
    expect(created).toMatchObject({
      workspaceMode: "worktree", baseBranch: "main", worktreeStatus: "pending", gitStatusInvalidationReason: "worktree_created",
    });
    expect(created?.featureBranch).toMatch(/^autopr\/fix-login-/);
    expect(created?.sandboxId).toBeUndefined();
  });

  it("starts from an explicit base branch and rejects one that is too long", async () => {
    const { ctx, rows } = await context();
    const threadId = String(await handlerOf(create)(ctx, { projectId: "project-1", baseBranch: " release " }));
    expect(rows("threads").find((row) => row.threadId === threadId)).toMatchObject({ baseBranch: "release" });
    await expect(handlerOf(create)(ctx, { projectId: "project-1", baseBranch: "x".repeat(500) }))
      .rejects.toMatchObject({ data: { code: "INVALID_BASE_BRANCH" } });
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
});

describe("side threads", () => {
  const createSide = async (ctx: unknown, parentThreadId: string) => String(await handlerOf(createSideThread)(ctx, { parentThreadId }));
  const ids = (rows: unknown) => (rows as Array<{ threadId: string }>).map((row) => row.threadId);

  async function sideContext() {
    const tokenHash = await hashAgentPersistenceToken("token");
    const { db, rows } = fakeDb({
      projects: [{ projectId: "project-1", authorId: "owner" }],
      threads: [{
        threadId: "parent", projectId: "project-1", authorId: "owner", title: "Main",
        workspaceMode: "worktree", sandboxId: "parent-machine", featureBranch: "feature",
        agentProvider: "openai-codex", agentModel: "gpt-5",
      }],
    });
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };
    const thread = (threadId: string) => rows("threads").find((row) => row.threadId === threadId);
    return { ctx, rows, thread, tokenHash };
  }

  it("creates a child without a machine of its own that keeps the parent's model and reuses an unused one", async () => {
    const { ctx, rows, thread } = await sideContext();
    const first = await createSide(ctx, "parent");
    expect(thread(first)).toMatchObject({ parentThreadId: "parent", agentProvider: "openai-codex", agentModel: "gpt-5" });
    expect(thread(first)?.sandboxId).toBeUndefined();
    expect(thread(first)?.workspaceMode).toBeUndefined();
    expect(await createSide(ctx, "parent")).toBe(first);

    await ctx.db.insert("messages", { messageId: "m1", threadId: first, projectId: "project-1", authorId: "owner", role: "user" });
    const second = await createSide(ctx, "parent");
    expect(second).not.toBe(first);
    await expect(handlerOf(createSideThread)(ctx, { parentThreadId: second })).rejects.toThrow();
    expect(rows("threads")).toHaveLength(3);
  });

  it("keeps side threads out of thread lists", async () => {
    const { ctx } = await sideContext();
    const sideThreadId = await createSide(ctx, "parent");
    expect(ids(await handlerOf(listForSidebar)(ctx, {}))).toEqual(["parent"]);
    expect(ids(await handlerOf(listByProject)(ctx, { projectId: "project-1" }))).toEqual(["parent"]);
    expect(await handlerOf(listSideThreads)(ctx, { parentThreadId: "parent" })).toMatchObject([
      { threadId: sideThreadId, hasMessages: false },
    ]);
  });

  it("runs on the parent's machine and refreshes the parent's git status when it finishes", async () => {
    const { ctx, thread, tokenHash } = await sideContext();
    const sideThreadId = await createSide(ctx, "parent");
    await ctx.db.insert("messages", {
      messageId: "assistant-1", threadId: sideThreadId, projectId: "project-1", authorId: "owner",
      role: "assistant", agentPersistenceTokenHash: tokenHash,
    });

    await handlerOf(markTaskTurnStartedInternal)(ctx, {
      threadId: sideThreadId, assistantMessageId: "assistant-1", tokenHash, runId: "run-1", sandboxId: "parent-machine",
    });
    expect(thread(sideThreadId)).toMatchObject({ currentRunId: "run-1", isLive: true });

    await markFinished(ctx, { threadId: sideThreadId, runId: "run-1" });
    expect(thread("parent")).toMatchObject({ gitStatusInvalidationReason: "agent_changes" });
    expect(thread(sideThreadId)?.unreadAt).toBeUndefined();
  });

  it("does not start while the parent holds the Git lease or delete the parent machine while it runs", async () => {
    const { ctx, thread } = await sideContext();
    const sideThreadId = await createSide(ctx, "parent");
    const parent = thread("parent")!;
    await ctx.db.patch(parent._id, { gitMutationId: "git-1", gitMutationStartedAt: Date.now() });
    await expect(handlerOf(createTurn)(ctx, {
      projectId: "project-1", threadId: sideThreadId, userMessage: { messageId: "u1", parts: [] }, assistantMessageId: "a1",
    })).rejects.toMatchObject({ data: { code: "GIT_OPERATION_ACTIVE" } });

    await ctx.db.patch(parent._id, { gitMutationId: undefined, gitMutationStartedAt: undefined });
    await ctx.db.patch(thread(sideThreadId)!._id, { isLive: true });
    expect(await handlerOf(claimThreadMachineDeletionInternal)(ctx, {
      threadId: "parent", sandboxId: "parent-machine", attemptId: "delete-1",
    })).toBe(false);
    await ctx.db.patch(thread(sideThreadId)!._id, { isLive: false });
    expect(await handlerOf(claimThreadMachineDeletionInternal)(ctx, {
      threadId: "parent", sandboxId: "parent-machine", attemptId: "delete-1",
    })).toBe(true);
  });

  it("is deleted with its parent", async () => {
    const { ctx, rows } = await sideContext();
    await createSide(ctx, "parent");
    await handlerOf(removeInternal)(ctx, { authorId: "owner", threadId: "parent" });
    expect(rows("threads")).toHaveLength(0);
  });
});

describe("unread threads", () => {
  it("marks a thread unread when its run finishes", async () => {
    const { ctx, thread } = await context();
    await markTaskStarted(ctx, { threadId: "thread-1", runId: "run-1" });
    expect(thread().unreadAt).toBeUndefined();
    await markFinished(ctx, { threadId: "thread-1", runId: "run-1" });
    expect(thread()).toMatchObject({ isLive: false, unreadAt: expect.any(Number) });

    await ctx.db.patch(thread()._id, { unreadAt: undefined });
    await markFinished(ctx, { threadId: "thread-1", runId: "run-1" });
    expect(thread().unreadAt).toBeUndefined();
  });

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
        { threadId: "direct-pr", projectId: "project-1", authorId: "owner", pullRequestNumber: 42 },
        { threadId: "discovered-pr", projectId: "project-1", authorId: "owner", gitStatus: { pullRequest: { number: 42 } } },
        { threadId: "other-pr", projectId: "project-1", authorId: "owner", pullRequestNumber: 99, gitStatus: { pullRequest: { number: 42 } } },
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

  it("lists sibling feature branches without reading messages and supports indexed turn replay and title lookup", async () => {
    const queriedTables: string[] = [];
    const { db } = fakeDb({
      projects: [{ projectId: "project-1", authorId: "owner" }],
      threads: [
        { threadId: "t1", projectId: "project-1", authorId: "owner", featureBranch: "autopr/one" },
        { threadId: "t2", projectId: "project-1", authorId: "owner", featureBranch: "autopr/two" },
        { threadId: "side-1", projectId: "project-1", authorId: "owner", parentThreadId: "t1" },
      ],
      messages: [
        { messageId: "s1", threadId: "t1", projectId: "project-1", authorId: "owner", role: "system", parts: [{ type: "text", text: "sys" }], createdAt: 10 },
        { messageId: "u1", threadId: "t1", projectId: "project-1", authorId: "owner", role: "user", parts: [{ type: "text", text: "First prompt" }], createdAt: 20 },
        { messageId: "a1", threadId: "t1", projectId: "project-1", authorId: "owner", role: "assistant", parts: [], createdAt: 20 },
      ],
    });
    const trackedDb = {
      ...db,
      query: (table: string) => {
        queriedTables.push(table);
        return db.query(table);
      },
    };
    const ctx = { db: trackedDb, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };

    expect(await handlerOf(listFeatureBranchesByProject)(ctx, { projectId: "project-1", excludeThreadId: "t1" })).toEqual(["autopr/two"]);
    expect(queriedTables).not.toContain("messages");

    expect(await handlerOf(getFirstUserMessageForTitle)(ctx, { threadId: "t1" })).toBe("First prompt");
    expect(await handlerOf(createTurn)(ctx, {
      projectId: "project-1",
      threadId: "t1",
      userMessage: { messageId: "u1", parts: [{ type: "text", text: "First prompt" }] },
      assistantMessageId: "a-new",
    })).toBe("a1");
  });
});

describe("harness turns that outlive their worker", () => {
  const prompt = { promptId: "prompt-1", assistantMessageId: "assistant-1", runId: "run-1" };

  it("records the running prompt and its conversation for the run that posted it", async () => {
    const { ctx, tokenHash, thread } = await context({ currentRunId: "run-1", isLive: true });
    await handlerOf(recordHarnessPromptFromAgentInternal)(ctx, {
      threadId: "thread-1", assistantMessageId: "assistant-1", tokenHash, runId: "run-1", promptId: "prompt-1", conversationId: "conversation-1",
    });
    expect(thread()).toMatchObject({ conversationId: "conversation-1", harnessPrompt: prompt });
  });

  it("moves the run to the worker that takes over, and only from the run that owns the prompt", async () => {
    const { ctx, tokenHash, thread } = await context({ currentRunId: "run-1", isLive: true, harnessPrompt: prompt });
    const handOver = handlerOf(handOverRunFromAgentInternal);
    const args = { threadId: "thread-1", assistantMessageId: "assistant-1", tokenHash };
    expect(await handOver(ctx, { ...args, fromRunId: "run-other", toRunId: "run-2", recovery: false })).toBe(false);
    expect(await handOver(ctx, { ...args, fromRunId: "run-1", toRunId: "run-2", recovery: false })).toBe(true);
    expect(thread()).toMatchObject({ currentRunId: "run-2", isLive: true, harnessPrompt: { ...prompt, runId: "run-2", recoveries: 0 } });
    expect(await handOver(ctx, { ...args, fromRunId: "run-1", toRunId: "run-2", recovery: false })).toBe(true);
  });

  it("accepts a recovery worker that already marked itself started", async () => {
    const { ctx, thread } = await context({ currentRunId: "run-2", isLive: true, harnessPrompt: prompt });
    expect(await handlerOf(recoverHarnessRun)(ctx, { threadId: "thread-1", fromRunId: "run-1", toRunId: "run-2" })).toBe(true);
    expect(thread().harnessPrompt).toMatchObject({ runId: "run-2", recoveries: 1 });
  });

  it("stops recovering a turn whose workers keep dying", async () => {
    const { ctx, thread } = await context({ currentRunId: "run-4", isLive: true, harnessPrompt: { ...prompt, runId: "run-4", recoveries: 3 } });
    expect(await handlerOf(recoverHarnessRun)(ctx, { threadId: "thread-1", fromRunId: "run-4", toRunId: "run-5" })).toBe(false);
    expect(thread().currentRunId).toBe("run-4");
  });

  it("forgets the prompt when the run ends", async () => {
    const { ctx, thread } = await context({ currentRunId: "run-1", isLive: true, harnessPrompt: prompt });
    await markFinished(ctx, { threadId: "thread-1", runId: "run-1" });
    expect(thread().harnessPrompt).toBeUndefined();
    expect(thread().currentRunId).toBeUndefined();
  });
});

describe("the machine's Autopr tools token", () => {
  it("is registered on the machine's thread and finds that thread, and is forgotten with the machine", async () => {
    const { ctx, tokenHash, thread } = await context({ worktreePath: "/home/user/app", agentProvider: "claude-code", agentModel: "opus-5-5" });
    await handlerOf(registerMcpTokenFromAgentInternal)(ctx, { threadId: "thread-1", assistantMessageId: "assistant-1", tokenHash, mcpTokenHash: "mcp-hash" });
    expect(thread().mcpTokenHash).toBe("mcp-hash");
    expect(await handlerOf(mcpThread)(ctx, { tokenHash: "mcp-hash" })).toMatchObject({
      threadId: "thread-1", sandboxId: "thread-machine-1", worktreePath: "/home/user/app",
      agentProvider: "claude-code", agentModel: "opus-5-5", pilot: false, subAgentsEnabled: true,
    });
    expect(await handlerOf(mcpThread)(ctx, { tokenHash: "other" })).toBeNull();
  });
});
