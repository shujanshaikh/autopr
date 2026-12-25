import { getFunctionName } from "convex/server";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";

import crons from "./crons";
import { hashAgentPersistenceToken } from "./lib/agentPersistence";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { AUTOPR_SERVER_ISSUER, AUTOPR_SERVER_SUBJECT } from "./lib/serverIdentity";
import { getDesktopSandboxInternal, recordSetupSnapshot, touchSandboxForPreviewInternal, updateSandboxRuntimeStatusInternal } from "./projects";
import {
  beginGitMutation,
  claimIdleThreadMachineDeletionInternal,
  claimThreadMachineDeletionInternal,
  completeThreadMachineSetup,
  deferIdleThreadMachineDeletionInternal,
  deleteMergedPullRequestMachines,
  isMergedMachineUnusedInternal,
  listIdleThreadMachinesInternal,
  markThreadMachineDeletedInternal,
  recordThreadMachineInternal,
  releaseThreadMachineDeletionInternal,
  reserveThreadSandbox,
  reserveWorktreeInternal,
  startIdleThreadMachineCleanupInternal,
  touchThreadMachineInternal,
} from "./threads";

const DAY_MS = 24 * 60 * 60_000;
const THREAD_MACHINE_IDLE_DELETE_MS = 30 * DAY_MS;

const project = { projectId: "project-1", authorId: "owner", repoFullName: "acme/app", sandboxStatus: "ready", sandboxId: "base-1", repoName: "app" };
const machineThread = {
  threadId: "thread-1", projectId: "project-1", authorId: "owner",
  sandboxId: "machine-1", sandboxRuntimeStatus: "stopped", worktreeStatus: "ready",
} as const;

async function context(
  threads: Array<Record<string, unknown>> = [machineThread],
  userSettings: Array<Record<string, unknown>> = [],
) {
  const tokenHash = await Effect.runPromise(hashAgentPersistenceToken("token"));
  const { db, rows } = fakeDb({
    projects: [{ ...project, sandboxRuntimeStatus: "stopped" }],
    threads,
    userSettings,
    messages: [{
      threadId: "thread-1", projectId: "project-1", authorId: "owner", messageId: "assistant-1",
      role: "assistant", agentPersistenceTokenHash: tokenHash,
    }],
  });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };
  return { ctx, project: () => rows("projects")[0]!, thread: (index = 0) => rows("threads")[index]! };
}

describe("thread machine resolution", () => {
  it("points desktop, terminal, recording and status lookups at the thread machine, never the project's", async () => {
    const { ctx, thread } = await context([
      machineThread,
      { ...machineThread, threadId: "thread-2", sandboxId: undefined, worktreeStatus: "pending" },
      { ...machineThread, threadId: "side-1", parentThreadId: "thread-1", sandboxId: undefined, worktreeStatus: undefined },
    ]);
    const lookup = (threadId: string) => handlerOf(getDesktopSandboxInternal)(ctx, { authorId: "owner", projectId: "project-1", threadId });
    expect(await lookup("thread-1")).toMatchObject({ sandboxId: "machine-1", sandboxRuntimeStatus: "stopped" });
    expect(await lookup("side-1")).toMatchObject({ sandboxId: "machine-1" });
    await expect(lookup("thread-2")).rejects.toMatchObject({ data: { code: "THREAD_MACHINE_NOT_READY" } });

    await handlerOf(updateSandboxRuntimeStatusInternal)(ctx, {
      authorId: "owner", projectId: "project-1", threadId: "side-1", sandboxRuntimeStatus: "started",
    });
    expect(thread(0)).toMatchObject({ sandboxRuntimeStatus: "started" });
    expect(thread(2)).toMatchObject({ sandboxRuntimeStatus: "stopped" });
  });
});

describe("thread machine setup", () => {
  const preparing = { ...machineThread, sandboxId: undefined, worktreeStatus: "provisioning", worktreeProvisionAttemptId: "current" } as const;

  it("does not reclaim a thread another request already made ready", async () => {
    const { ctx, thread } = await context([{ ...machineThread, baseBranch: "main", featureBranch: "x", worktreePath: "/home/app", headSha: "abc" }]);
    const reservation = await handlerOf(reserveWorktreeInternal)(ctx, {
      authorId: "owner", threadId: "thread-1", baseBranch: "main", featureBranch: "x", attemptId: "late",
    });
    expect(reservation).toEqual({ acquired: false, ready: true });
    expect(thread()).toMatchObject({ worktreeStatus: "ready" });
  });

  it("records the booted machine only for the current attempt", async () => {
    const { ctx, thread } = await context([preparing]);
    const args = { authorId: "owner", threadId: "thread-1", attemptId: "current", sandboxId: "new" } as const;
    expect(await handlerOf(recordThreadMachineInternal)(ctx, { ...args, attemptId: "old" })).toBe(false);
    expect(await handlerOf(recordThreadMachineInternal)(ctx, args)).toBe(true);
    expect(thread()).toMatchObject({ sandboxId: "new", sandboxLastActiveAt: expect.any(Number), worktreeStatus: "provisioning" });
  });

  it("marks the checkout ready only for the attempt and machine that prepared it", async () => {
    const { ctx, thread } = await context([{ ...preparing, sandboxId: "machine-1" }]);
    const args = { threadId: "thread-1", attemptId: "current", sandboxId: "machine-1", worktreePath: "/home/app", featureBranch: "x", headSha: "def456" };
    expect(await handlerOf(completeThreadMachineSetup)(ctx, { ...args, attemptId: "old" })).toEqual({ status: "replaced" });
    expect(await handlerOf(completeThreadMachineSetup)(ctx, { ...args, sandboxId: "other" })).toEqual({ status: "replaced" });
    expect(thread()).toMatchObject({ worktreeStatus: "provisioning" });
    expect(await handlerOf(completeThreadMachineSetup)(ctx, args)).toEqual({ status: "ready" });
    expect(thread()).toMatchObject({ worktreeStatus: "ready", worktreePath: "/home/app", headSha: "def456", worktreeProvisionAttemptId: undefined });
  });
});

describe("setup snapshots", () => {
  const snapshot = (snapshotId: string, createdAt: number) => ({ snapshotId, setupHash: "h", createdAt });

  it("keeps the newest snapshot and hands back the one to delete", async () => {
    const { ctx, project } = await context();
    const server = { ...ctx, auth: { getUserIdentity: async () => ({ issuer: AUTOPR_SERVER_ISSUER, subject: AUTOPR_SERVER_SUBJECT }) } };
    const record = (value: ReturnType<typeof snapshot>) =>
      handlerOf(recordSetupSnapshot)(server, { authorId: "owner", projectId: "project-1", snapshot: value });
    await expect(handlerOf(recordSetupSnapshot)(ctx, { authorId: "owner", projectId: "project-1", snapshot: snapshot("mine", 5) }))
      .rejects.toMatchObject({ data: { code: "UNAUTHORIZED" } });
    expect(await record(snapshot("first", 10))).toBeNull();
    expect(await record(snapshot("second", 20))).toEqual(snapshot("first", 10));
    expect(await record(snapshot("second", 20))).toBeNull();
    expect(await record(snapshot("late", 15))).toEqual(snapshot("late", 15));
    expect(project().setupSnapshot).toEqual(snapshot("second", 20));
  });
});

describe("thread machine state", () => {
  it("lists machines asleep for 30 days and forgets a deleted one so the next turn recreates it", async () => {
    const old = Date.now() - THREAD_MACHINE_IDLE_DELETE_MS - 1;
    const { ctx, thread } = await context([
      { ...machineThread, sandboxLastActiveAt: old },
      { ...machineThread, threadId: "thread-2", sandboxId: "machine-2", sandboxLastActiveAt: Date.now() },
    ]);
    const idle = await handlerOf(listIdleThreadMachinesInternal)(ctx, { now: Date.now(), limit: 10 });
    expect(idle).toEqual([{
      authorId: "owner", projectId: "project-1", threadId: "thread-1", sandboxId: "machine-1", idleSince: expect.any(Number),
    }]);

    expect(await handlerOf(markThreadMachineDeletedInternal)(ctx, { threadId: "thread-1", sandboxId: "machine-1" })).toBe(true);
    expect(thread()).toMatchObject({ sandboxId: undefined, sandboxLastActiveAt: undefined, worktreeStatus: "pending" });
    expect(await handlerOf(listIdleThreadMachinesInternal)(ctx, { now: Date.now() + THREAD_MACHINE_IDLE_DELETE_MS + 1, limit: 10 })).toHaveLength(1);
  });

  it("deletes each person's machines after the number of days they chose, most overdue first", async () => {
    const now = Date.now();
    const asleep = (authorId: string, days: number) => ({
      ...machineThread, threadId: `${authorId}-${days}`, authorId, sandboxId: `${authorId}-${days}`, sandboxLastActiveAt: now - days * DAY_MS - 1,
    });
    const { ctx } = await context(
      [asleep("week", 6), asleep("week", 10), asleep("week", 40), asleep("fortnight", 8), asleep("fortnight", 16), asleep("owner", 15), asleep("owner", 31)],
      [{ authorId: "week", sandboxRetentionDays: 7 }, { authorId: "fortnight", sandboxRetentionDays: 14 }],
    );
    const list = (limit: number) => handlerOf(listIdleThreadMachinesInternal)(ctx, { now, limit });
    const expected = [["week-40", 7], ["week-10", 7], ["fortnight-16", 14], ["owner-31", 30]] as const;
    expect(await list(10)).toMatchObject(expected.map(([threadId, days]) => ({ threadId, idleSince: now - days * DAY_MS })));
    expect(await list(1)).toMatchObject([{ threadId: "week-40" }]);
  });

  it("does not move a thread up the sidebar when its machine is deleted", async () => {
    const { ctx, thread } = await context([{ ...machineThread, updatedAt: 5 }]);
    await handlerOf(markThreadMachineDeletedInternal)(ctx, { threadId: "thread-1", sandboxId: "machine-1" });
    expect(thread()).toMatchObject({ sandboxId: undefined, updatedAt: 5 });
  });

  it("does not delete an idle machine that woke up after the cron listed it", async () => {
    const idleSince = Date.now() - THREAD_MACHINE_IDLE_DELETE_MS;
    const { ctx, thread } = await context([{ ...machineThread, sandboxLastActiveAt: idleSince - 1 }]);
    await handlerOf(touchThreadMachineInternal)(ctx, { threadId: "thread-1", sandboxId: "machine-1" });
    expect(await handlerOf(claimIdleThreadMachineDeletionInternal)(ctx, { threadId: "thread-1", sandboxId: "machine-1", idleSince, attemptId: "cleanup-1" })).toBe(false);
    expect(thread()).toMatchObject({ sandboxId: "machine-1" });
  });

  it("does not delete an idle machine whose thread just queued a turn", async () => {
    const idleSince = Date.now() - THREAD_MACHINE_IDLE_DELETE_MS;
    const queued = { status: "queued", assistantMessageId: "reply", expiresAt: Date.now() + 60_000 };
    const { ctx, thread } = await context([{ ...machineThread, sandboxLastActiveAt: idleSince - 1, run: queued }]);
    expect(await handlerOf(claimIdleThreadMachineDeletionInternal)(ctx, { threadId: "thread-1", sandboxId: "machine-1", idleSince, attemptId: "cleanup-1" })).toBe(false);
    expect(thread()).toMatchObject({ sandboxId: "machine-1" });
    expect(thread().sandboxDeletionClaim).toBeUndefined();
  });

  it("keeps an idle machine discoverable until provider deletion succeeds", async () => {
    const idleSince = Date.now() - THREAD_MACHINE_IDLE_DELETE_MS;
    const { ctx, thread } = await context([{ ...machineThread, sandboxLastActiveAt: idleSince - 1 }]);
    const machine = { threadId: "thread-1", sandboxId: "machine-1" };
    const claim = handlerOf(claimIdleThreadMachineDeletionInternal);
    const first = { ...machine, attemptId: "cleanup-1" };
    const retry = { ...machine, attemptId: "cleanup-2" };
    expect(await claim(ctx, { ...first, idleSince })).toBe(true);
    expect(thread()).toMatchObject({ sandboxId: "machine-1", sandboxLastActiveAt: idleSince - 1 });
    expect(await handlerOf(listIdleThreadMachinesInternal)(ctx, { now: idleSince + THREAD_MACHINE_IDLE_DELETE_MS, limit: 1 })).toHaveLength(1);
    expect(await claim(ctx, { ...retry, idleSince })).toBe(false);
    await handlerOf(deferIdleThreadMachineDeletionInternal)(ctx, { ...machine, idleSince, activeAt: idleSince - 1 });
    expect(thread()).toMatchObject({ sandboxDeletionClaim: { attemptId: "cleanup-1" } });
    expect(await handlerOf(touchThreadMachineInternal)(ctx, machine)).toBe(false);
    await expect(handlerOf(reserveThreadSandbox)(ctx, machine)).rejects.toMatchObject({ data: { code: "THREAD_MACHINE_DELETING" } });

    await handlerOf(deferIdleThreadMachineDeletionInternal)(ctx, { ...first, idleSince, activeAt: idleSince - 1 });
    expect(thread()).toMatchObject({ sandboxId: "machine-1", sandboxDeletionClaim: undefined });
    expect(await claim(ctx, { ...retry, idleSince })).toBe(true);
    expect(await handlerOf(markThreadMachineDeletedInternal)(ctx, first)).toBe(false);
    expect(await handlerOf(markThreadMachineDeletedInternal)(ctx, retry)).toBe(true);
    expect(thread()).toMatchObject({ sandboxId: undefined, sandboxLastActiveAt: undefined, worktreeStatus: "pending" });
  });

  it("holds off idle deletion when a preview or a Git action reserves the thread machine", async () => {
    const idleSince = Date.now() - THREAD_MACHINE_IDLE_DELETE_MS;
    const machine = { threadId: "thread-1", sandboxId: "machine-1" };
    for (const surface of ["desktop", "terminal", "recording", "git"]) {
      const { ctx } = await context([{ ...machineThread, sandboxLastActiveAt: idleSince - 1 }]);
      if (surface === "git") await handlerOf(reserveThreadSandbox)(ctx, machine);
      else await handlerOf(touchSandboxForPreviewInternal)(ctx, {
        authorId: "owner", projectId: "project-1", threadId: "thread-1",
      });
      expect(await handlerOf(claimIdleThreadMachineDeletionInternal)(ctx, { ...machine, idleSince, attemptId: "cleanup" })).toBe(false);
    }
  });

  it("lets only a thread's owner reserve its machine, and only the machine it has now", async () => {
    const { ctx, thread } = await context();
    const reserve = (subject: string | null, sandboxId: string) => handlerOf(reserveThreadSandbox)(
      { ...ctx, auth: { getUserIdentity: async () => subject && { subject } } }, { threadId: "thread-1", sandboxId },
    );
    await expect(reserve("someone-else", "machine-1")).rejects.toMatchObject({ data: { code: "UNAUTHORIZED" } });
    await expect(reserve(null, "machine-1")).rejects.toMatchObject({ data: { code: "UNAUTHORIZED" } });
    await expect(reserve("owner", "machine-old")).rejects.toMatchObject({ data: { code: "THREAD_MACHINE_CHANGED" } });
    expect(thread().sandboxLastActiveAt).toBeUndefined();
    await reserve("owner", "machine-1");
    expect(thread().sandboxLastActiveAt).toEqual(expect.any(Number));
  });

  it("never deletes a machine while a turn, a Git operation or a checkout uses it, and lets a refused deletion go", async () => {
    const machine = { threadId: "thread-1", sandboxId: "machine-1", attemptId: "delete-1" };
    for (const busy of [
      { run: { status: "running", runId: "run-1", assistantMessageId: "reply" } },
      { run: { status: "queued", assistantMessageId: "queued", expiresAt: Date.now() + 60_000 } },
      { gitLease: { operationId: "git-1", action: "commit", startedAt: Date.now() } },
      { worktreeStatus: "provisioning", worktreeProvisionAttemptId: "attempt", worktreeUpdatedAt: Date.now() },
    ]) {
      const row = { ...machineThread, ...busy };
      const { ctx } = await context([row]);
      expect(await handlerOf(claimThreadMachineDeletionInternal)(ctx, { ...machine, worktreeStatus: row.worktreeStatus })).toBe(false);
    }

    const { ctx, thread } = await context();
    expect(await handlerOf(claimThreadMachineDeletionInternal)(ctx, { ...machine, worktreeStatus: "provisioning" })).toBe(false);
    expect(await handlerOf(claimThreadMachineDeletionInternal)(ctx, { ...machine, worktreeStatus: "ready" })).toBe(true);
    await expect(handlerOf(reserveThreadSandbox)(ctx, machine)).rejects.toMatchObject({ data: { code: "THREAD_MACHINE_DELETING" } });
    await handlerOf(releaseThreadMachineDeletionInternal)(ctx, machine);
    expect(thread()).toMatchObject({ sandboxId: "machine-1", sandboxDeletionClaim: undefined });
  });

  it("keeps a machine from being bound or a Git operation from starting while a delete holds the thread", async () => {
    const pending = { ...machineThread, sandboxId: undefined, worktreeStatus: "provisioning", worktreeProvisionAttemptId: "a", worktreeUpdatedAt: 0 };
    const { ctx } = await context([pending]);
    expect(await handlerOf(claimThreadMachineDeletionInternal)(ctx, { threadId: "thread-1", attemptId: "delete-1", worktreeStatus: "provisioning" })).toBe(true);
    expect(await handlerOf(recordThreadMachineInternal)(ctx, {
      authorId: "owner", threadId: "thread-1", attemptId: "a", sandboxId: "late",
    })).toBe(false);
    await expect(handlerOf(beginGitMutation)(ctx, { threadId: "thread-1", mutationId: "m", action: "commit" }))
      .rejects.toMatchObject({ data: { code: "THREAD_MACHINE_DELETING" } });
  });
});

describe("hourly idle machine check", () => {
  const asleep = (days: number, thread: Record<string, unknown> = {}) =>
    ({ ...machineThread, sandboxLastActiveAt: Date.now() - days * DAY_MS - 1, ...thread });

  const started = async (...seed: Parameters<typeof context>) => {
    const { ctx } = await context(...seed);
    const runAfter = vi.fn(async (_delay: number, _action: Parameters<typeof getFunctionName>[0], _args: Record<string, unknown>) => null);
    await handlerOf(startIdleThreadMachineCleanupInternal)({ ...ctx, scheduler: { runAfter } }, {});
    return runAfter.mock.calls.map(([delay, action, args]) => [delay, getFunctionName(action), args]);
  };
  const once = [[0, "threadMachineActions:deleteIdleThreadMachines", {}]];

  it("is what the cron runs", () => {
    expect(crons.crons["delete idle thread machines"]).toMatchObject({
      name: "threads:startIdleThreadMachineCleanupInternal", schedule: { type: "interval", hours: 1 },
    });
  });

  it("starts nothing when no machine is due", async () => {
    expect(await started([])).toEqual([]);
    expect(await started(
      [asleep(29), asleep(6, { threadId: "week", authorId: "week" }), { ...machineThread, threadId: "no-activity" }],
      [{ authorId: "week", sandboxRetentionDays: 7 }],
    )).toEqual([]);
  });

  it("starts the cleanup once, whether one machine is due or many are", async () => {
    expect(await started([asleep(31)])).toEqual(once);
    expect(await started([asleep(8)], [{ authorId: "owner", sandboxRetentionDays: 7 }])).toEqual(once);
    expect(await started([asleep(15)], [{ authorId: "owner", sandboxRetentionDays: 14 }])).toEqual(once);
    expect(await started(Array.from({ length: 60 }, (_, index) => asleep(31, { threadId: `thread-${index}` })))).toEqual(once);
  });

  it("starts the cleanup for an entry without a machine, which only the cleanup can clear", async () => {
    expect(await started([asleep(31, { sandboxId: undefined })])).toEqual(once);
  });
});

describe("machines of merged pull requests", () => {
  const merged = { repository: "Acme/App", number: 7, headSha: "abc", mergedAt: 100 };

  it("schedules deletion for every thread on the pull request that has its own machine", async () => {
    const pullRequest = { number: 7, url: "u", branch: "x" };
    const { ctx } = await context([
      { ...machineThread, pullRequest },
      { ...machineThread, threadId: "found-by-git", sandboxId: "machine-2", gitStatus: { pullRequest: { number: 7 } } },
      { ...machineThread, threadId: "other", sandboxId: "machine-3", pullRequest: { ...pullRequest, number: 8 }, gitStatus: { pullRequest: { number: 7 } } },
      { ...machineThread, threadId: "no-machine", sandboxId: undefined, pullRequest },
      { ...machineThread, threadId: "other-project", projectId: "project-2", sandboxId: "machine-4", pullRequest },
    ]);
    const runAfter = vi.fn(async (_delay: number, _action: unknown, _args: Record<string, unknown>) => null);
    const server = {
      ...ctx,
      scheduler: { runAfter },
      auth: { getUserIdentity: async () => ({ issuer: AUTOPR_SERVER_ISSUER, subject: AUTOPR_SERVER_SUBJECT }) },
    };
    await expect(handlerOf(deleteMergedPullRequestMachines)({ ...server, auth: ctx.auth }, merged)).rejects.toMatchObject({ data: { code: "UNAUTHORIZED" } });
    await handlerOf(deleteMergedPullRequestMachines)(server, merged);
    expect(runAfter.mock.calls.map(([delay, , args]) => [delay, args.threadId, args.sandboxId, args.headSha])).toEqual([
      [0, "thread-1", "machine-1", "abc"],
      [0, "found-by-git", "machine-2", "abc"],
    ]);
  });

  it("counts a machine as unused until someone messages the thread after the merge", async () => {
    const { ctx } = await context();
    const unused = (sandboxId = "machine-1") =>
      handlerOf(isMergedMachineUnusedInternal)(ctx, { threadId: "thread-1", sandboxId, mergedAt: 100 });
    await ctx.db.insert("messages", { threadId: "thread-1", role: "user", createdAt: 99 });
    expect(await unused()).toBe(true);
    expect(await unused("replaced")).toBe(false);
    await ctx.db.insert("messages", { threadId: "thread-1", role: "user", createdAt: 101 });
    expect(await unused()).toBe(false);
  });
});
