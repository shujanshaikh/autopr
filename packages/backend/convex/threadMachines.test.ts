import { describe, expect, it } from "vite-plus/test";

import { hashAgentPersistenceToken } from "./lib/agentPersistence";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { THREAD_MACHINE_IDLE_DELETE_MS, threadMachineContext, threadSandboxTarget, usableSetupSnapshot } from "./lib/threadMachine";
import { claimSetupSnapshotBuildInternal, getDesktopSandboxInternal, markBranchSwitching, markSetupSnapshotBaseStoppedInternal, releaseBaseMachineLease, reserveBaseMachineLease, reserveSandboxForPreviewInternal, updateSandboxRuntimeStatusInternal } from "./projects";
import {
  beginGitMutation,
  claimIdleThreadMachineDeletionInternal,
  claimThreadMachineSync,
  completeThreadMachineSync,
  deferIdleThreadMachineDeletionInternal,
  listIdleThreadMachinesInternal,
  markAgentSessionTurnStartedInternal,
  markSandboxAwakeFromAgentInternal,
  markTaskTurnStartedInternal,
  markThreadMachineDeletedInternal,
  recordWorktreeMachineInternal,
  reserveThreadSandbox,
  touchThreadMachineInternal,
} from "./threads";

const project = { projectId: "project-1", authorId: "owner", sandboxStatus: "ready", sandboxId: "base-1", sandboxProvider: "e2b", repoName: "app" };
const machineThread = {
  threadId: "thread-1", projectId: "project-1", authorId: "owner", workspaceMode: "worktree",
  sandboxSource: "snapshot", sandboxId: "machine-1", sandboxProvider: "e2b", sandboxRuntimeStatus: "stopped",
  worktreeStatus: "ready", sandboxSync: "base",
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
  it("sends thread work to the thread's own machine and legacy threads to the project machine", () => {
    expect(threadSandboxTarget(project as never, machineThread)).toEqual({ sandboxId: "machine-1", sandboxProvider: "e2b" });
    expect(threadSandboxTarget(project as never, { workspaceMode: "worktree" })).toEqual({ sandboxId: "base-1", sandboxProvider: "e2b" });
    expect(threadSandboxTarget(project as never, { ...machineThread, sandboxId: undefined })).toBeUndefined();
  });

  it("only boots from a snapshot taken on the project's provider", () => {
    const snapshot = { snapshotId: "s", provider: "daytona", setupHash: "h", baseBranch: "main", baseSha: "a", createdAt: 1 } as const;
    expect(usableSetupSnapshot({ ...project, setupSnapshot: snapshot } as never)).toBeUndefined();
    expect(usableSetupSnapshot({ ...project, sandboxProvider: "daytona", setupSnapshot: snapshot } as never)).toBe(snapshot);
  });

  it("tells the agent which machine path ran", () => {
    expect(threadMachineContext({ sandboxSource: "snapshot" })).toContain("post-setup snapshot");
    expect(threadMachineContext({ sandboxSource: "fork" })).toContain("forked");
    expect(threadMachineContext({ workspaceMode: "worktree" })).toContain("shares the project's VM");
  });

  it("points desktop, terminal, recording and status lookups at the thread machine", async () => {
    const { ctx } = await context();
    const desktop = await handlerOf(getDesktopSandboxInternal)(ctx, { authorId: "owner", projectId: "project-1", threadId: "thread-1" });
    expect(desktop).toMatchObject({ sandboxId: "machine-1", sandboxProvider: "e2b", sandboxRuntimeStatus: "stopped" });
    const base = await handlerOf(getDesktopSandboxInternal)(ctx, { authorId: "owner", projectId: "project-1" });
    expect(base).toMatchObject({ sandboxId: "base-1" });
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
    expect(thread()).toMatchObject({ sandboxSource: "snapshot", sandboxId: undefined, sandboxLastActiveAt: undefined, worktreeStatus: "pending" });
    expect(await handlerOf(listIdleThreadMachinesInternal)(ctx, { idleSince: Date.now() + 1, limit: 10 })).toHaveLength(1);
  });

  it("clears the pending origin sync only for the machine it ran on", async () => {
    const { ctx, thread } = await context();
    await handlerOf(completeThreadMachineSync)(ctx, { threadId: "thread-1", sandboxId: "other", headSha: "x" });
    expect(thread()).toMatchObject({ sandboxSync: "base" });
    await handlerOf(completeThreadMachineSync)(ctx, { threadId: "thread-1", sandboxId: "machine-1", headSha: "def456" });
    expect(thread()).toMatchObject({ sandboxSync: undefined, headSha: "def456" });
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
      else await handlerOf(reserveSandboxForPreviewInternal)(ctx, {
        authorId: "owner", projectId: "project-1", threadId: "thread-1", leaseId: surface,
      });
      expect(await handlerOf(claimIdleThreadMachineDeletionInternal)(ctx, { ...machine, idleSince, attemptId: "cleanup" })).toBe(false);
    }
  });

  it("records a booted machine for the active worktree reservation before the worktree is ready", async () => {
    const { ctx, thread } = await context([{ ...machineThread, sandboxId: undefined, worktreeStatus: "provisioning", worktreeProvisionAttemptId: "current" }]);
    const args = {
      authorId: "owner", threadId: "thread-1", attemptId: "current", worktreePath: "/home/repo",
      machine: { sandboxId: "new", sandboxSource: "snapshot", sandboxProvider: "e2b", sandboxSync: "base" },
    } as const;
    expect(await handlerOf(recordWorktreeMachineInternal)(ctx, { ...args, attemptId: "old" })).toBe(false);
    expect(await handlerOf(recordWorktreeMachineInternal)(ctx, args)).toBe(true);
    expect(thread()).toMatchObject({ sandboxId: "new", sandboxLastActiveAt: expect.any(Number), worktreeStatus: "provisioning" });
  });

  it("does not index activity when the agent reports a machine that has already been deleted", async () => {
    const { ctx, tokenHash, thread } = await context([{ ...machineThread, sandboxId: undefined }]);
    await handlerOf(markSandboxAwakeFromAgentInternal)(ctx, { threadId: "thread-1", tokenHash });
    expect(thread().sandboxLastActiveAt).toBeUndefined();
  });

  it("lets only one request restore a recreated machine's branch at a time", async () => {
    const { ctx } = await context([{ ...machineThread, sandboxSync: "restore" }]);
    const claim = handlerOf(claimThreadMachineSync);
    expect(await claim(ctx, { threadId: "thread-1", sandboxId: "machine-1" })).toBe(true);
    expect(await claim(ctx, { threadId: "thread-1", sandboxId: "machine-1" })).toBe(false);
  });

  it("builds the setup snapshot at most once an hour, even after a failed attempt", async () => {
    const { db } = fakeDb({ projects: [{ ...project, setupSnapshotCheckedAt: Date.now() - 1_000 }] });
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };
    expect(await handlerOf(claimSetupSnapshotBuildInternal)(ctx, { authorId: "owner", projectId: "project-1", attemptId: "a" })).toBe(false);
  });
});

describe("base machine snapshot reservation", () => {
  const key = { authorId: "owner", projectId: "project-1", attemptId: "snapshot" };
  const checkout = { threadId: "thread-1", projectId: "project-1", authorId: "owner", workspaceMode: "checkout" };

  it("refuses to reserve the base machine for a snapshot while a checkout turn is live", async () => {
    const { ctx } = await context([{ ...checkout, isLive: true }]);
    expect(await handlerOf(claimSetupSnapshotBuildInternal)(ctx, key)).toBe(false);
  });

  it("keeps a snapshot and a shared-machine Git operation from overlapping", async () => {
    const leased = await context([checkout]);
    expect(await handlerOf(beginGitMutation)(leased.ctx, { threadId: "thread-1", mutationId: "git-1", action: "pull" })).toEqual({ acquired: true });
    expect(await handlerOf(claimSetupSnapshotBuildInternal)(leased.ctx, key)).toBe(false);

    const building = await context([checkout]);
    expect(await handlerOf(claimSetupSnapshotBuildInternal)(building.ctx, key)).toBe(true);
    await expect(handlerOf(beginGitMutation)(building.ctx, { threadId: "thread-1", mutationId: "git-2", action: "pull" })).rejects.toMatchObject({
      data: { code: "PROJECT_SETUP_SNAPSHOT_BUILDING" },
    });
  });

  it("keeps a snapshot and a project branch switch from overlapping", async () => {
    const switching = await context([]);
    await handlerOf(markBranchSwitching)(switching.ctx, { projectId: "project-1", repoBranch: "release" });
    expect(await handlerOf(claimSetupSnapshotBuildInternal)(switching.ctx, key)).toBe(false);

    const building = await context([]);
    expect(await handlerOf(claimSetupSnapshotBuildInternal)(building.ctx, key)).toBe(true);
    await expect(handlerOf(markBranchSwitching)(building.ctx, { projectId: "project-1", repoBranch: "release" })).rejects.toMatchObject({
      data: { code: "PROJECT_SETUP_SNAPSHOT_BUILDING" },
    });
  });

  it("holds off a snapshot while a pull request checkout leases the base machine", async () => {
    const leased = await context([]);
    const lease = { projectId: "project-1", leaseId: "pull-request-1" };
    await handlerOf(reserveBaseMachineLease)(leased.ctx, lease);
    expect(await handlerOf(claimSetupSnapshotBuildInternal)(leased.ctx, key)).toBe(false);
    await handlerOf(releaseBaseMachineLease)(leased.ctx, lease);
    expect(await handlerOf(claimSetupSnapshotBuildInternal)(leased.ctx, key)).toBe(true);
    await expect(handlerOf(reserveBaseMachineLease)(leased.ctx, { ...lease, leaseId: "pull-request-2" })).rejects.toMatchObject({
      data: { code: "PROJECT_SETUP_SNAPSHOT_BUILDING" },
    });
  });

  it("refuses a checkout turn after a snapshot has reserved the base machine", async () => {
    const { ctx, tokenHash, thread } = await context([checkout]);
    expect(await handlerOf(claimSetupSnapshotBuildInternal)(ctx, key)).toBe(true);
    await expect(handlerOf(markAgentSessionTurnStartedInternal)(ctx, { threadId: "thread-1", tokenHash, runId: "run" })).rejects.toMatchObject({
      data: { code: "PROJECT_SETUP_SNAPSHOT_BUILDING" },
    });
    expect(thread().isLive).not.toBe(true);
  });
  it("claims base access before a task worker can open a checkout machine", async () => {
    const { ctx, tokenHash, thread } = await context([checkout]);
    const start = handlerOf(markTaskTurnStartedInternal);
    const args = { threadId: "thread-1", tokenHash, runId: "run", sandboxId: "base-1", assistantMessageId: "assistant-1" };
    expect(await handlerOf(claimSetupSnapshotBuildInternal)(ctx, key)).toBe(true);
    await expect(start(ctx, args)).rejects.toMatchObject({ data: { code: "PROJECT_SETUP_SNAPSHOT_BUILDING" } });
    expect(thread().isLive).not.toBe(true);

    const idle = await context([checkout]);
    await start(idle.ctx, args);
    expect(idle.thread().isLive).toBe(true);
    expect(await handlerOf(claimSetupSnapshotBuildInternal)(idle.ctx, key)).toBe(false);
  });

  it("keeps a preview and a base machine snapshot from reserving the machine at the same time", async () => {
    const preview = { authorId: key.authorId, projectId: key.projectId, leaseId: "desktop" };
    const active = await context([checkout]);
    await handlerOf(reserveSandboxForPreviewInternal)(active.ctx, preview);
    expect(await handlerOf(claimSetupSnapshotBuildInternal)(active.ctx, key)).toBe(false);

    const building = await context([checkout]);
    expect(await handlerOf(claimSetupSnapshotBuildInternal)(building.ctx, key)).toBe(true);
    for (const leaseId of ["desktop", "terminal"]) {
      await expect(handlerOf(reserveSandboxForPreviewInternal)(building.ctx, { ...preview, leaseId })).rejects.toMatchObject({
        data: { code: "PROJECT_SETUP_SNAPSHOT_BUILDING" },
      });
    }
  });

  it("keeps the base runtime stopped during a cold snapshot even if a status poll saw it running", async () => {
    const { ctx, project } = await context();
    const { attemptId: _attemptId, ...projectKey } = key;
    await handlerOf(updateSandboxRuntimeStatusInternal)(ctx, { ...projectKey, sandboxRuntimeStatus: "started" });
    expect(await handlerOf(claimSetupSnapshotBuildInternal)(ctx, key)).toBe(true);
    await handlerOf(markSetupSnapshotBaseStoppedInternal)(ctx, key);
    await handlerOf(updateSandboxRuntimeStatusInternal)(ctx, { ...projectKey, sandboxRuntimeStatus: "started" });
    expect(project().sandboxRuntimeStatus).toBe("stopped");
  });

});
