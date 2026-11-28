import { describe, expect, it } from "vite-plus/test";

import { hashAgentPersistenceToken } from "./lib/agentPersistence";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { createTurn } from "./messages";
import {
  claimThreadMachineDeletionInternal,
  createSideThread,
  listByProject,
  listForSidebar,
  listSideThreads,
  markRunFinished,
  markRunStarted,
  markSandboxAwakeFromAgentInternal,
  markTaskTurnStartedInternal,
  removeInternal,
  setUnread,
} from "./threads";

const markTaskStarted = handlerOf(markRunStarted);
const markFinished = handlerOf(markRunFinished);
const markAwake = handlerOf(markSandboxAwakeFromAgentInternal);

async function context(threadState: Record<string, unknown> = {}) {
  const tokenHash = await hashAgentPersistenceToken("token");
  const { db, rows } = fakeDb({
    projects: [{ projectId: "project-1", authorId: "owner", sandboxStatus: "ready", sandboxRuntimeStatus: "stopped" }],
    threads: [{
      threadId: "thread-1", projectId: "project-1", authorId: "owner",
      agentSessionPersistenceTokenHashes: [tokenHash],
      ...threadState,
    }],
    messages: [{
      messageId: "assistant-1", threadId: "thread-1", projectId: "project-1", authorId: "owner",
      role: "assistant", agentPersistenceTokenHash: tokenHash,
    }],
  });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };
  return { ctx, tokenHash, project: () => rows("projects")[0]!, thread: () => rows("threads")[0]! };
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
    const { ctx, project } = await context();
    await markTaskStarted(ctx, { threadId: "thread-1", runId: "run-1" });
    await markFinished(ctx, { threadId: "thread-1", runId: "run-1" });
    expect(project()).toMatchObject({ sandboxRuntimeStatus: "stopped" });
  });

  it("marks the sandbox started once a task worker has opened it", async () => {
    const { ctx, tokenHash, project } = await context();
    await markAwake(ctx, { threadId: "thread-1", tokenHash, assistantMessageId: "assistant-1" });
    expect(project()).toMatchObject({ sandboxRuntimeStatus: "started" });
  });

  it("marks the sandbox started once a session worker has opened it", async () => {
    const { ctx, tokenHash, project } = await context();
    await markAwake(ctx, { threadId: "thread-1", tokenHash });
    expect(project()).toMatchObject({ sandboxRuntimeStatus: "started" });
  });

  it("rejects a worker without a valid grant", async () => {
    const { ctx, project } = await context();
    await expect(markAwake(ctx, { threadId: "thread-1", tokenHash: "wrong" })).rejects.toThrow();
    expect(project()).toMatchObject({ sandboxRuntimeStatus: "stopped" });
  });
});

describe("side threads", () => {
  const createSide = async (ctx: unknown, parentThreadId: string) => String(await handlerOf(createSideThread)(ctx, { parentThreadId }));
  const ids = (rows: unknown) => (rows as Array<{ threadId: string }>).map((row) => row.threadId);

  async function sideContext() {
    const tokenHash = await hashAgentPersistenceToken("token");
    const { db, rows } = fakeDb({
      projects: [{ projectId: "project-1", authorId: "owner", sandboxStatus: "ready", sandboxId: "project-machine" }],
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

  it("creates a checkout-mode child that keeps the parent's model and reuses an unused one", async () => {
    const { ctx, rows, thread } = await sideContext();
    const first = await createSide(ctx, "parent");
    expect(thread(first)).toMatchObject({
      parentThreadId: "parent", workspaceMode: "checkout", agentProvider: "openai-codex", agentModel: "gpt-5",
    });
    expect(thread(first)?.sandboxId).toBeUndefined();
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
