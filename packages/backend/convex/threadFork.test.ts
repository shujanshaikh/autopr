import { describe, expect, it, vi } from "vite-plus/test";

import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { withPurgeScheduler } from "./lib/scheduler.test-helper";
import { createTurn, earlierTurnsCost, patchAssistantInternal } from "./messages";
import { fork, forkSourceMachineInternal, removeInternal } from "./threads";

const owner = { authorId: "owner", projectId: "project-1" };
const cost = (total: number) => ({ usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cost: { total } } });

const message = (messageId: string, role: "user" | "assistant", createdAt: number, extra: object = {}) => ({
  ...owner, threadId: "thread-1", messageId, role, parts: [{ type: "text", text: messageId }], createdAt, updatedAt: createdAt + 5, ...extra,
});

function context(threadState: Record<string, unknown> = {}) {
  const { db, rows } = fakeDb({
    projects: [{ ...owner, defaultBranch: "main" }],
    threads: [{
      ...owner, threadId: "thread-1", title: "Fix login", createdAt: 0, agentProvider: "anthropic", agentModel: "claude",
      baseBranch: "main", featureBranch: "autopr/fix-login", worktreeStatus: "ready", worktreePath: "/repo", headSha: "abc",
      sandboxId: "machine-1", sandboxEnvironmentVariables: [{ envName: "API_KEY", updatedAt: 1 }], sandboxEnvironmentRevision: 2,
      pullRequest: { number: 7, url: "u", branch: "autopr/fix-login" }, pilotThreadId: "pilot-1", pinnedAt: 3,
      ...threadState,
    }],
    threadEnvironments: [{ threadId: "thread-1", projectId: "project-1", ciphertext: "sealed" }],
    messages: [
      message("u1", "user", 10),
      message("a1", "assistant", 10, { partsPieces: ["p1"], partsOpenPiece: "p2", agentPersistenceTokenHash: "secret", metadata: cost(1) }),
      message("u2", "user", 20),
      message("a2", "assistant", 20),
    ],
  });
  const runMutation = vi.fn();
  const deletedObjects = () => runMutation.mock.calls.map(([, args]) => (args as { key: string }).key).sort();
  const { ctx, runAll } = withPurgeScheduler({ db, runMutation, auth: { getUserIdentity: async () => ({ subject: "owner" }) } });
  const forkAt = async (messageId: string, threadId = "thread-1") => await handlerOf(fork)(ctx, { threadId, messageId }) as string;
  const startRemoving = (threadId: string) => handlerOf(removeInternal)(ctx, { authorId: "owner", threadId });
  const remove = async (threadId: string) => {
    await startRemoving(threadId);
    await runAll();
  };
  const messagesOf = (threadId: string) => rows("messages").filter((row) => row.threadId === threadId);
  const threadOf = (threadId: string) => rows("threads").find((row) => row.threadId === threadId)!;
  return { ctx, rows, forkAt, startRemoving, runAll, remove, messagesOf, threadOf, deletedObjects };
}

const pieces = ["p1", "p2"].map((piece) => `assistant-message-parts/owner/thread-1/a1/${piece}.json`);

describe("forking a thread", () => {
  it("copies the conversation up to the chosen reply into an independent thread", async () => {
    const { forkAt, messagesOf, threadOf, rows } = context();
    const forkId = await forkAt("a1");

    const copies = messagesOf(forkId);
    expect(copies.map(({ role, parts, createdAt }) => ({ role, parts, createdAt }))).toEqual([
      { role: "user", parts: [{ type: "text", text: "u1" }], createdAt: 10 },
      { role: "assistant", parts: [{ type: "text", text: "a1" }], createdAt: 10 },
    ]);
    expect(copies.map((copy) => copy.messageId)).not.toContain("a1");
    expect(copies[1]!.agentPersistenceTokenHash).toBeUndefined();
    expect(messagesOf("thread-1")).toHaveLength(4);

    const forked = threadOf(forkId);
    expect(forked).toMatchObject({
      title: "Fork of Fix login", agentProvider: "anthropic", agentModel: "claude", baseBranch: "main", worktreeStatus: "pending",
      sandboxEnvironmentRevision: 2,
      forkedFrom: { threadId: "thread-1", messageId: copies[1]!.messageId, repliedAt: 15, branch: "autopr/fix-login" },
    });
    expect(forked.featureBranch).not.toBe("autopr/fix-login");
    for (const field of ["sandboxId", "headSha", "pullRequest", "pilotThreadId", "pinnedAt", "run"]) expect(forked[field]).toBeUndefined();
    expect(rows("threadEnvironments")).toContainEqual(expect.objectContaining({ threadId: forkId, ciphertext: "sealed" }));
  });

  it("takes new turns, and counts only its own turns as its cost", async () => {
    const { ctx, forkAt, messagesOf, threadOf } = context();
    const forkId = await forkAt("a1");
    const send = (id: string) => handlerOf(createTurn)(ctx, {
      projectId: "project-1", threadId: forkId, userMessage: { messageId: id, parts: [] }, assistantMessageId: `${id}-reply`,
    });
    await send("next");
    expect(messagesOf(forkId)).toHaveLength(4);
    expect(await handlerOf(earlierTurnsCost)(ctx, { threadId: forkId })).toMatchObject({ total: 0 });
    const since = threadOf(forkId).createdAt as number;
    expect(await handlerOf(earlierTurnsCost)(ctx, { threadId: forkId, since })).toMatchObject({ total: 0 });
    expect(await handlerOf(earlierTurnsCost)(ctx, { threadId: forkId, since: 0 })).toMatchObject({ total: 1 });
  });

  it("refuses a reply that is still being written, a user message, a Pilot, a side thread and another author's thread", async () => {
    const running = context({ run: { status: "running", runId: "run-1", assistantMessageId: "a2" } });
    await expect(running.forkAt("a2")).rejects.toThrow("AGENT_RUN_ACTIVE");
    expect(await running.forkAt("a1")).toEqual(expect.any(String));

    await expect(context().forkAt("u1")).rejects.toThrow("NOT_FOUND");
    await expect(context({ pilot: { face: "a" } }).forkAt("a1")).rejects.toThrow("THREAD_NOT_FORKABLE");
    await expect(context({ parentThreadId: "parent" }).forkAt("a1")).rejects.toThrow("THREAD_NOT_FORKABLE");
    await expect(context({ authorId: "someone-else" }).forkAt("a1")).rejects.toThrow("UNAUTHORIZED");
  });
});

describe("message parts shared between a thread and its forks", () => {
  it("keeps the stored objects until the last thread that shows them is deleted, in any order", async () => {
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 0, 2]]) {
      const { forkAt, remove, messagesOf, deletedObjects } = context();
      const first = await forkAt("a1");
      const second = await forkAt(messagesOf(first)[1]!.messageId as string, first);
      expect(messagesOf(second)[1]!.partsOwner).toEqual({ threadId: "thread-1", messageId: "a1" });

      const threads = ["thread-1", first, second];
      await remove(threads[order[0]!]!);
      await remove(threads[order[1]!]!);
      expect(deletedObjects()).toEqual([]);
      await remove(threads[order[2]!]!);
      expect(deletedObjects()).toEqual(pieces);
    }
  });

  it("deletes them once when every thread that shows them is deleted at the same time", async () => {
    const { forkAt, startRemoving, runAll, rows, deletedObjects } = context();
    const forkId = await forkAt("a1");
    await startRemoving("thread-1");
    await startRemoving(forkId);
    await runAll();
    expect(rows("messages")).toEqual([]);
    expect(deletedObjects()).toEqual(pieces);
  });

  it("deletes a piece the original gained after the fork, and keeps the ones the fork shows", async () => {
    const p3 = "assistant-message-parts/owner/thread-1/a1/p3.json";
    for (const first of ["original", "fork"]) {
      const { ctx, forkAt, remove, deletedObjects } = context();
      const forkId = await forkAt("a1");
      await handlerOf(patchAssistantInternal)(ctx, {
        authorId: "owner", threadId: "thread-1", assistantMessageId: "a1", base: ["p1"], piece: "p2", openPiece: "p3", parts: [],
      });
      await remove(first === "original" ? "thread-1" : forkId);
      expect(deletedObjects()).toEqual(first === "original" ? [p3] : []);
      await remove(first === "original" ? forkId : "thread-1");
      expect(deletedObjects()).toEqual([...pieces, p3]);
    }
  });

  it("keeps a piece when it cannot look at every fork that may show it", async () => {
    const { forkAt, remove, messagesOf, deletedObjects } = context();
    for (let fork = 0; fork < 8; fork += 1) {
      const copy = messagesOf(await forkAt("a1"))[1]!;
      Object.assign(copy, { parts: ["x".repeat(1_000_000)], ...(fork < 7 ? { partsPieces: [], partsOpenPiece: undefined } : {}) });
    }
    await remove("thread-1");
    expect(deletedObjects()).toEqual([]);
  });

  it("keeps them when a late save replaces the original reply's parts", async () => {
    const save = { authorId: "owner", threadId: "thread-1", assistantMessageId: "a1", base: ["p1"], parts: [] };
    const alone = context();
    expect(await handlerOf(patchAssistantInternal)(alone.ctx, save)).toMatchObject({ removedKeys: [pieces[1]] });

    const forked = context();
    await forked.forkAt("a1");
    expect(await handlerOf(patchAssistantInternal)(forked.ctx, save)).toMatchObject({ removedKeys: [] });
  });
});

describe("the machine a fork copies", () => {
  const source = (ctx: unknown, threadId: string) => handlerOf(forkSourceMachineInternal)(ctx, { authorId: "owner", threadId });

  it("is its source's, or the nearest ancestor's when the source never had one", async () => {
    const { ctx, forkAt, messagesOf } = context();
    const first = await forkAt("a1");
    const second = await forkAt(messagesOf(first)[1]!.messageId as string, first);
    expect(await source(ctx, first)).toEqual({ sandboxId: "machine-1" });
    expect(await source(ctx, second)).toEqual({ sandboxId: "machine-1" });
  });

  it("is nothing once the source's is gone", async () => {
    const { ctx, forkAt, threadOf, remove } = context();
    const forkId = await forkAt("a1");
    threadOf("thread-1").sandboxDeletionClaim = { attemptId: "x", expiresAt: 1 };
    expect(await source(ctx, forkId)).toBeNull();
    delete threadOf("thread-1").sandboxDeletionClaim;
    await remove("thread-1");
    expect(await source(ctx, forkId)).toBeNull();
  });
});
