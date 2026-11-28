import { describe, expect, it } from "vite-plus/test";

import { hashAgentPersistenceToken } from "./lib/agentPersistence";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { AUTOPR_SERVER_ISSUER, AUTOPR_SERVER_SUBJECT } from "./lib/serverIdentity";
import { THREAD_MACHINE_IDLE_DELETE_MS, threadMachineContext, threadSandboxTarget, usableSetupSnapshot } from "./lib/threadMachine";
import { getDesktopSandboxInternal, recordSetupSnapshot, touchSandboxForPreviewInternal, updateSandboxRuntimeStatusInternal } from "./projects";
import {
  beginGitMutation,
  claimIdleThreadMachineDeletionInternal,
  claimThreadMachineDeletionInternal,
  completeThreadMachineSetup,
  deferIdleThreadMachineDeletionInternal,
  failThreadMachineSetup,
  listIdleThreadMachinesInternal,
  markSandboxAwakeFromAgentInternal,
  markThreadMachineDeletedInternal,
  recordThreadMachineInternal,
  releaseThreadMachineDeletionInternal,
  reserveThreadSandbox,
  reserveWorktreeInternal,
  touchThreadMachineInternal,
} from "./threads";

const project = { projectId: "project-1", authorId: "owner", sandboxStatus: "ready", sandboxId: "base-1", sandboxProvider: "e2b", repoName: "app" };
const machineThread = {
  threadId: "thread-1", projectId: "project-1", authorId: "owner", workspaceMode: "worktree",
  sandboxId: "machine-1", sandboxProvider: "e2b", sandboxRuntimeStatus: "stopped", worktreeStatus: "ready",
} as const;

async function context(threads: Array<Record<string, unknown>> = [machineThread]) {
  const tokenHash = await hashAgentPersistenceToken("token");
  const { db, rows } = fakeDb({
    projects: [{ ...project, sandboxRuntimeStatus: "stopped" }],
    threads: threads.map((thread) => ({ ...thread, agentSessionPersistenceTokenHashes: [tokenHash] })),
    messages: [{
      threadId: "thread-1", projectId: "project-1", authorId: "owner", messageId: "assistant-1",
      role: "assistant", agentPersistenceTokenHash: tokenHash,
    }],
  });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };
  return { ctx, tokenHash, project: () => rows("projects")[0]!, thread: (index = 0) => rows("threads")[index]! };
}

describe("thread machine resolution", () => {
  it("sends a machine thread to its own machine and a shared thread to the project machine", () => {
    expect(threadSandboxTarget(project as never, machineThread)).toEqual({ sandboxId: "machine-1", sandboxProvider: "e2b" });
    expect(threadSandboxTarget(project as never, { workspaceMode: "worktree" })).toBeUndefined();
    expect(threadSandboxTarget(project as never, { workspaceMode: "checkout" })).toEqual({ sandboxId: "base-1", sandboxProvider: "e2b" });
  });

  it("only boots from a snapshot taken on the project's provider", () => {
    const snapshot = { snapshotId: "s", provider: "daytona", setupHash: "h", createdAt: 1 } as const;
    expect(usableSetupSnapshot({ ...project, setupSnapshot: snapshot } as never)).toBeUndefined();
    expect(usableSetupSnapshot({ ...project, sandboxProvider: "daytona", setupSnapshot: snapshot } as never)).toBe(snapshot);
  });

  it("tells the agent whether it shares the machine", () => {
    expect(threadMachineContext({ workspaceMode: "worktree" })).toContain("its own VM");
    expect(threadMachineContext({ workspaceMode: "checkout" })).toContain("other shared-machine threads");
  });

  it("points desktop, terminal, recording and status lookups at the thread machine, never the project's", async () => {
    const { ctx } = await context([machineThread, { ...machineThread, threadId: "thread-2", sandboxId: undefined, worktreeStatus: "pending" }]);
    const lookup = (threadId?: string) => handlerOf(getDesktopSandboxInternal)(ctx, { authorId: "owner", projectId: "project-1", threadId });
    expect(await lookup("thread-1")).toMatchObject({ sandboxId: "machine-1", sandboxProvider: "e2b", sandboxRuntimeStatus: "stopped" });
    expect(await lookup()).toMatchObject({ sandboxId: "base-1" });
    await expect(lookup("thread-2")).rejects.toMatchObject({ data: { code: "THREAD_MACHINE_NOT_READY" } });
  });
});

describe("thread machine setup", () => {
  const preparing = { ...machineThread, sandboxId: undefined, worktreeStatus: "provisioning", worktreeProvisionAttemptId: "current" } as const;

  it("does not reclaim a thread another request already made ready", async () => {
    const { ctx, thread } = await context([{ ...machineThread, baseBranch: "main", featureBranch: "x", worktreePath: "/home/app", headSha: "abc" }]);
    const reservation = await handlerOf(reserveWorktreeInternal)(ctx, {
      authorId: "owner", threadId: "thread-1", baseBranch: "main", featureBranch: "x", worktreePath: "/home/app", attemptId: "late",
    });
    expect(reservation).toEqual({ acquired: false, ready: true });
    expect(thread()).toMatchObject({ worktreeStatus: "ready" });
  });

  it("records the booted machine only for the current attempt", async () => {
    const { ctx, thread } = await context([preparing]);
    const args = { authorId: "owner", threadId: "thread-1", attemptId: "current", sandboxId: "new", sandboxProvider: "e2b" } as const;
    expect(await handlerOf(recordThreadMachineInternal)(ctx, { ...args, attemptId: "old" })).toBe(false);
    expect(await handlerOf(recordThreadMachineInternal)(ctx, args)).toBe(true);
    expect(thread()).toMatchObject({ sandboxId: "new", sandboxLastActiveAt: expect.any(Number), worktreeStatus: "provisioning" });
  });

  it("marks the checkout ready only for the attempt and machine that prepared it", async () => {
    const { ctx, thread } = await context([{ ...preparing, sandboxId: "machine-1" }]);
    const args = { threadId: "thread-1", attemptId: "current", sandboxId: "machine-1", worktreePath: "/home/app", headSha: "def456" };
    expect(await handlerOf(completeThreadMachineSetup)(ctx, { ...args, attemptId: "old" })).toBe(false);
    expect(await handlerOf(completeThreadMachineSetup)(ctx, { ...args, sandboxId: "other" })).toBe(false);
    expect(thread()).toMatchObject({ worktreeStatus: "provisioning" });
    expect(await handlerOf(completeThreadMachineSetup)(ctx, args)).toBe(true);
    expect(thread()).toMatchObject({ worktreeStatus: "ready", worktreePath: "/home/app", headSha: "def456", worktreeProvisionAttemptId: undefined });
  });

  it("records a failed checkout so the next turn retries on the same machine", async () => {
    const { ctx, thread } = await context([{ ...preparing, sandboxId: "machine-1" }]);
    await handlerOf(failThreadMachineSetup)(ctx, { threadId: "thread-1", attemptId: "current", sandboxId: "machine-1", error: "clone failed" });
    expect(thread()).toMatchObject({ worktreeStatus: "failed", worktreeError: "clone failed", sandboxId: "machine-1" });
  });
});

describe("setup snapshots", () => {
  const snapshot = (snapshotId: string, createdAt: number) => ({ snapshotId, provider: "e2b" as "e2b" | "daytona", setupHash: "h", createdAt });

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
    expect(await record({ ...snapshot("other", 30), provider: "daytona" })).toMatchObject({ snapshotId: "other" });
    expect(project().setupSnapshot).toEqual(snapshot("second", 20));
  });
});

describe("thread machine state", () => {
  it("records runtime status and activity on the thread machine, not the project", async () => {
    const { ctx, tokenHash, project, thread } = await context();
    await handlerOf(updateSandboxRuntimeStatusInternal)(ctx, {
      authorId: "owner", projectId: "project-1", threadId: "thread-1", sandboxRuntimeStatus: "stopped",
    });
    await handlerOf(markSandboxAwakeFromAgentInternal)(ctx, { threadId: "thread-1", tokenHash });
    expect(thread()).toMatchObject({ sandboxRuntimeStatus: "started" });
    expect(thread().sandboxLastActiveAt).toEqual(expect.any(Number));
    expect(project()).toMatchObject({ sandboxRuntimeStatus: "stopped" });
  });

  it("lists machines asleep for 14 days and forgets a deleted one so the next turn recreates it", async () => {
    const old = Date.now() - THREAD_MACHINE_IDLE_DELETE_MS - 1;
    const { ctx, thread } = await context([
      { ...machineThread, sandboxLastActiveAt: old },
      { ...machineThread, threadId: "thread-2", sandboxId: "machine-2", sandboxLastActiveAt: Date.now() },
    ]);
    const idle = await handlerOf(listIdleThreadMachinesInternal)(ctx, { idleSince: Date.now() - THREAD_MACHINE_IDLE_DELETE_MS, limit: 10 });
    expect(idle).toEqual([{ authorId: "owner", projectId: "project-1", threadId: "thread-1", sandboxId: "machine-1", sandboxProvider: "e2b" }]);

    expect(await handlerOf(markThreadMachineDeletedInternal)(ctx, { threadId: "thread-1", sandboxId: "machine-1" })).toBe(true);
    expect(thread()).toMatchObject({ sandboxId: undefined, sandboxLastActiveAt: undefined, worktreeStatus: "pending" });
    expect(await handlerOf(listIdleThreadMachinesInternal)(ctx, { idleSince: Date.now() + 1, limit: 10 })).toHaveLength(1);
  });

  it("does not delete an idle machine that woke up after the cron listed it", async () => {
    const idleSince = Date.now() - THREAD_MACHINE_IDLE_DELETE_MS;
    const { ctx, thread } = await context([{ ...machineThread, sandboxLastActiveAt: idleSince - 1 }]);
    await handlerOf(touchThreadMachineInternal)(ctx, { threadId: "thread-1", sandboxId: "machine-1" });
    expect(await handlerOf(claimIdleThreadMachineDeletionInternal)(ctx, { threadId: "thread-1", sandboxId: "machine-1", idleSince, attemptId: "cleanup-1" })).toBe(false);
    expect(thread()).toMatchObject({ sandboxId: "machine-1" });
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
    expect(await handlerOf(listIdleThreadMachinesInternal)(ctx, { idleSince, limit: 1 })).toHaveLength(1);
    expect(await claim(ctx, { ...retry, idleSince })).toBe(false);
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

  it("does not index activity when the agent reports a machine that has already been deleted", async () => {
    const { ctx, tokenHash, thread } = await context([{ ...machineThread, sandboxId: undefined }]);
    await handlerOf(markSandboxAwakeFromAgentInternal)(ctx, { threadId: "thread-1", tokenHash });
    expect(thread().sandboxLastActiveAt).toBeUndefined();
  });

  it("never deletes a machine while a turn, a Git operation or a checkout uses it, and lets a refused deletion go", async () => {
    const machine = { threadId: "thread-1", sandboxId: "machine-1", attemptId: "delete-1" };
    for (const busy of [
      { isLive: true },
      { runReservation: { assistantMessageId: "queued", expiresAt: Date.now() + 60_000 } },
      { gitMutationId: "git-1", gitMutationStartedAt: Date.now() },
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
      authorId: "owner", threadId: "thread-1", attemptId: "a", sandboxId: "late", sandboxProvider: "e2b",
    })).toBe(false);
    await expect(handlerOf(beginGitMutation)(ctx, { threadId: "thread-1", mutationId: "m", action: "commit" }))
      .rejects.toMatchObject({ data: { code: "THREAD_MACHINE_DELETING" } });
  });
});
