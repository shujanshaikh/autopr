import { describe, expect, it } from "vite-plus/test";

import { hashAgentPersistenceToken } from "./lib/agentPersistence";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { THREAD_MACHINE_IDLE_DELETE_MS, threadMachineContext, threadSandboxTarget, usableSetupSnapshot } from "./lib/threadMachine";
import { claimSetupSnapshotBuildInternal, getDesktopSandboxInternal, updateSandboxRuntimeStatusInternal } from "./projects";
import {
  claimIdleThreadMachineDeletionInternal,
  claimThreadMachineSync,
  completeThreadMachineSync,
  listIdleThreadMachinesInternal,
  markSandboxAwakeFromAgentInternal,
  markThreadMachineDeletedInternal,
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
    expect(await handlerOf(claimIdleThreadMachineDeletionInternal)(ctx, { threadId: "thread-1", sandboxId: "machine-1", idleSince })).toBe(false);
    expect(thread()).toMatchObject({ sandboxId: "machine-1" });
  });

  it("forgets an idle machine before deleting it, so a turn starting meanwhile gets a new one", async () => {
    const idleSince = Date.now() - THREAD_MACHINE_IDLE_DELETE_MS;
    const { ctx, thread } = await context([{ ...machineThread, sandboxLastActiveAt: idleSince - 1 }]);
    expect(await handlerOf(claimIdleThreadMachineDeletionInternal)(ctx, { threadId: "thread-1", sandboxId: "machine-1", idleSince })).toBe(true);
    expect(thread()).toMatchObject({ sandboxId: undefined, worktreeStatus: "pending" });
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
