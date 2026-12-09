import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { hashAgentPersistenceToken } from "./lib/agentPersistence";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { AUTOPR_SERVER_ISSUER, AUTOPR_SERVER_SUBJECT } from "./lib/serverIdentity";
import { createTurn, listThreadForAgentInternal, patchAssistantInternal } from "./messages";
import {
  claimThreadMachineDeletionInternal,
  createFromGithubPullRequest,
  createSideThread,
  handOverRunFromAgentInternal,
  markRunFinished,
  markSandboxAwakeFromAgentInternal,
  markTaskTurnStartedInternal,
  markRunFinishedFromAgentInternal,
  markRunStarted,
  recordAgentRunIssue,
  recordAgentRunIssueFromAgentInternal,
  recordPullRequestCiOutcome,
  deferStaleRun,
  listStaleRuns,
  recordRunHeartbeatFromAgentInternal,
  recoverRun,
  stopActiveTurn,
  removeInternal,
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

    await handlerOf(markTaskTurnStartedInternal)(ctx, {
      threadId: sideThreadId, assistantMessageId: "assistant-1", tokenHash, runId: "run-1", sandboxId: "parent-machine",
    });
    expect(thread(sideThreadId)).toMatchObject({ run: { status: "running", runId: "run-1", assistantMessageId: "assistant-1" } });

    await markFinished(ctx, { threadId: sideThreadId, runId: "run-1" });
    expect(thread("parent")).toMatchObject({ gitStatusInvalidationReason: "agent_changes" });
    expect(thread(sideThreadId)?.unreadAt).toBeUndefined();
  });

  it("does not start while the parent holds the Git lease or delete the parent machine while it runs", async () => {
    const { ctx, thread } = await sideContext();
    const sideThreadId = await createSide(ctx, "parent");
    const parent = thread("parent")!;
    await ctx.db.patch(parent._id, { gitLease: { operationId: "git-1", action: "commit", startedAt: Date.now() } });
    await expect(handlerOf(createTurn)(ctx, {
      projectId: "project-1", threadId: sideThreadId, userMessage: { messageId: "u1", parts: [] }, assistantMessageId: "a1",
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
    await handlerOf(removeInternal)(ctx, { authorId: "owner", threadId: "parent" });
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

  it("records which message a run streams when the run starts", async () => {
    const { ctx, tokenHash, thread } = await context();
    await handlerOf(markTaskTurnStartedInternal)(ctx, { ...args, tokenHash, runId: "run-1", sandboxId: "thread-machine-1" });
    expect(thread().run).toEqual({ status: "running", runId: "run-1", assistantMessageId: "assistant-1", staleAt: expect.any(Number) });
  });

  it("keeps the heartbeat of the run that owns the turn, and restarts it when a new worker takes over", async () => {
    const { ctx, tokenHash, thread } = await context({ run: { status: "running", runId: "run-1", assistantMessageId: "assistant-1", staleAt: 1 } });
    const beat = handlerOf(recordRunHeartbeatFromAgentInternal);
    await beat(ctx, { ...args, tokenHash, runId: "run-other" });
    expect(thread().run).toMatchObject({ runId: "run-1", staleAt: 1 });
    await beat(ctx, { ...args, tokenHash, runId: "run-1" });
    expect((thread().run as { staleAt: number }).staleAt).toBeGreaterThan(Date.now());

    await ctx.db.patch(thread()._id, { run: { status: "running", runId: "run-1", assistantMessageId: "assistant-1", staleAt: 1 } });
    await handlerOf(handOverRunFromAgentInternal)(ctx, { ...args, tokenHash, fromRunId: "run-1", toRunId: "run-2" });
    expect(thread().run).toMatchObject({ runId: "run-2" });
    expect((thread().run as { staleAt: number }).staleAt).toBeGreaterThan(Date.now());
  });

  it("keeps a save that lands late, or from a worker that lost the turn, from overwriting newer progress", async () => {
    const { ctx, rows, tokenHash } = await context({ run: { status: "running", runId: "run-1", assistantMessageId: "assistant-1" } });
    const patch = handlerOf(patchAssistantInternal);
    const parts = () => rows("messages")[0]!.parts;
    const save = (runId: string, seq: number) => patch(ctx, {
      ...args,
      authorId: "owner",
      agentPersistenceTokenHash: tokenHash,
      parts: [{ type: "text", text: `${runId}:${seq}` }],
      agentSave: { runId, seq },
    });

    expect(await save("run-1", 2)).toMatchObject({ applied: true });
    expect(await save("run-1", 1)).toMatchObject({ applied: false });
    expect(await save("run-1", 2)).toMatchObject({ applied: false });
    expect(await save("run-0", 9)).toMatchObject({ applied: false });
    expect(parts()).toEqual([{ type: "text", text: "run-1:2" }]);

    await handlerOf(handOverRunFromAgentInternal)(ctx, { ...args, tokenHash, fromRunId: "run-1", toRunId: "run-2" });
    expect(await save("run-2", 1)).toMatchObject({ applied: true });
    expect(await save("run-1", 3)).toMatchObject({ applied: false });
    expect(parts()).toEqual([{ type: "text", text: "run-2:1" }]);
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

  it("keeps the last failure on show until a new run starts", async () => {
    const issue = { runId: "run-2", message: "Failed", occurredAt: 1 };
    const { ctx, tokenHash, thread } = await context({ lastRun: { runId: "run-2", issue } });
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

  const running = (runId: string, staleAt?: number) => ({ status: "running", runId, assistantMessageId: `${runId}-reply`, staleAt });
  const asServer = { getUserIdentity: async () => ({ issuer: AUTOPR_SERVER_ISSUER, subject: AUTOPR_SERVER_SUBJECT }) };
  const asOwner = { getUserIdentity: async () => ({ subject: "owner" }) };

  it("lists only runs whose worker stopped beating, and only to the server", async () => {
    const now = Date.now();
    const { db } = fakeDb({
      threads: [
        { threadId: "silent", projectId: "project-1", authorId: "owner", run: running("run-silent", now - 60_000) },
        { threadId: "beating", projectId: "project-1", authorId: "owner", run: running("run-beating", now + 60_000) },
        { threadId: "legacy", projectId: "project-1", authorId: "owner", run: running("run-legacy") },
        { threadId: "queued", projectId: "project-1", authorId: "owner", run: { status: "queued", assistantMessageId: "q", expiresAt: 1 } },
        { threadId: "idle", projectId: "project-1", authorId: "owner" },
      ],
    });
    const list = handlerOf(listStaleRuns);
    expect(await list({ db, auth: asServer }, { now })).toEqual([{ threadId: "silent", projectId: "project-1", authorId: "owner", runId: "run-silent" }]);
    expect(await list({ db, auth: asServer }, { now: now + 10 * 60_000 })).toHaveLength(2);
    await expect(list({ db, auth: asOwner }, { now })).rejects.toThrow();
  });

  it("pushes back a checked run that is still stale, so the sweep reaches the runs behind it", async () => {
    const now = Date.now();
    const { db, rows } = fakeDb({
      threads: [
        { threadId: "checked", projectId: "project-1", authorId: "owner", run: running("run-checked", now - 60_000) },
        { threadId: "beating", projectId: "project-1", authorId: "owner", run: running("run-beating", now + 60_000) },
      ],
    });
    const runOf = (threadId: string) => rows("threads").find((row) => row.threadId === threadId)?.run as { runId: string; staleAt: number };
    const defer = handlerOf(deferStaleRun);
    await defer({ db, auth: asServer }, { threadId: "checked", runId: "run-other" });
    expect(runOf("checked").staleAt).toBe(now - 60_000);
    await defer({ db, auth: asServer }, { threadId: "checked", runId: "run-checked" });
    expect(runOf("checked").staleAt).toBeGreaterThan(now);
    expect(await handlerOf(listStaleRuns)({ db, auth: asServer }, { now })).toEqual([]);
    await defer({ db, auth: asServer }, { threadId: "beating", runId: "run-beating" });
    expect(runOf("beating").staleAt).toBe(now + 60_000);
    await expect(defer({ db, auth: asOwner }, { threadId: "checked", runId: "run-checked" })).rejects.toThrow();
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
    ["its worker finishing it", (ctx, tokenHash) =>
      handlerOf(markRunFinishedFromAgentInternal)(ctx, { ...agent, tokenHash, runId: "run-old", outcome: "succeeded" })],
    ["its worker failing it", (ctx, tokenHash) => handlerOf(recordAgentRunIssueFromAgentInternal)(ctx, { ...agent, tokenHash, issue })],
  ];

  it.each(late.flatMap(([name, report]) => [
    { name, report, when: "while the thread is idle", run: undefined },
    { name, report, when: "while the next turn is starting", run: { status: "queued", assistantMessageId: "assistant-3", expiresAt: Date.now() + 60_000 } },
  ]))("changes nothing: $name $when", async ({ report, run }) => {
    const { ctx, tokenHash, thread } = await context({ pilotThreadId: "pilot-1" });
    for (const [runId, assistantMessageId] of [["run-old", "assistant-1"], ["run-new", "assistant-2"]] as const) {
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
