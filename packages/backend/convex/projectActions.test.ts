import { SandboxError, SandboxNotFound, SandboxProviderFailure, SandboxRefused, type Sandboxes, type SdkSandboxHandle } from "@autopr/agent/sandbox";
import { Effect } from "effect";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { fakeActionCtx, fakeHandle, mutationNames } from "./lib/effect.test-helper";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { provisionThreadMachine, refreshDesktopActivity, removeWithSandbox } from "./projectActions";
import { listMachinesForRemovalInternal, touchSandboxForPreviewInternal, updateSandboxRuntimeStatusInternal } from "./projects";

const start = vi.hoisted(() => vi.fn<Sandboxes["Service"]["start"]>());
const status = vi.hoisted(() => vi.fn<Sandboxes["Service"]["status"]>());
const create = vi.hoisted(() => vi.fn<Sandboxes["Service"]["create"]>());
const destroy = vi.hoisted(() => vi.fn<Sandboxes["Service"]["delete"]>());

vi.mock("@autopr/agent/sandbox", async (importOriginal) => {
  const original = await importOriginal<typeof import("@autopr/agent/sandbox")>();
  const { Layer } = await import("effect");
  return { ...original, SandboxLayer: Layer.mock(original.Sandboxes)({ start, status, create, delete: destroy }) };
});

const TOUCH = "projects:touchSandboxForPreviewInternal";
const MARK = "projects:updateSandboxRuntimeStatusInternal";
const args = { projectId: "project-1", threadId: "thread-1" };

function setup(sandboxRuntimeStatus: string, overrides: Record<string, unknown> = {}) {
  const thread = { ...args, authorId: "owner", sandboxId: "machine-1", worktreeStatus: "ready", sandboxRuntimeStatus, ...overrides };
  const { db, rows } = fakeDb({
    projects: [{ projectId: "project-1", authorId: "owner", repoName: "app" }],
    threads: [thread, { ...args, threadId: "side-1", parentThreadId: "thread-1", authorId: "owner" }],
  });
  const ctx = fakeActionCtx((name, input) => {
    if (name === TOUCH) return handlerOf(touchSandboxForPreviewInternal)({ db }, input as never);
    if (name === MARK) return handlerOf(updateSandboxRuntimeStatusInternal)({ db }, input as never);
    throw new Error(`Unexpected call: ${name}`);
  }, "owner");
  const refresh = (input: typeof args & { asleep?: boolean }) => handlerOf(refreshDesktopActivity)(ctx, input);
  return { ctx, refresh, thread: (index = 0) => rows("threads")[index]! };
}

beforeEach(() => {
  start.mockReset();
  start.mockImplementation(() => Effect.succeed(fakeHandle({ id: "machine-1" })));
});

describe("refreshing a machine's activity", () => {
  it.each(["thread-1", "side-1"])("marks the machine's own thread started after waking it from %s", async (threadId) => {
    const { refresh, thread } = setup("stopped");
    await refresh({ ...args, threadId, asleep: true });
    expect(start).toHaveBeenCalledExactlyOnceWith("machine-1");
    expect(thread(0)).toMatchObject({ sandboxRuntimeStatus: "started", sandboxLastActiveAt: expect.any(Number) });
    expect(thread(1).sandboxRuntimeStatus).toBeUndefined();
  });

  it("marks the thread started when a status check records the sleep during the wake", async () => {
    const { refresh, thread } = setup("started");
    start.mockImplementation(() => Effect.sync(() => {
      thread().sandboxRuntimeStatus = "stopped";
      return fakeHandle({ id: "machine-1" });
    }));
    await refresh({ ...args, asleep: true });
    expect(thread()).toMatchObject({ sandboxRuntimeStatus: "started" });
  });

  it("only touches the machine for a terminal or desktop ping", async () => {
    const { ctx, refresh } = setup("started");
    await refresh(args);
    expect(mutationNames(ctx)).toEqual([TOUCH]);
  });

  it.each([
    ["refused", new SandboxRefused({ message: "No credit left." })],
    ["deleted", new SandboxNotFound({ message: "No such machine." })],
  ])("fails without marking a %s machine started", async (_name, reason) => {
    const { ctx, refresh, thread } = setup("stopped");
    start.mockImplementation(() => Effect.fail(new SandboxError({ sandboxId: "machine-1", reason })));
    await expect(refresh({ ...args, asleep: true })).rejects.toMatchObject({ data: { code: "SANDBOX_DESKTOP_ACTIVITY_FAILED" } });
    expect(mutationNames(ctx)).toEqual([TOUCH]);
    expect(thread()).toMatchObject({ sandboxRuntimeStatus: "stopped" });
  });

  it("does not wake a machine that is being deleted", async () => {
    const { refresh } = setup("stopped", { sandboxDeletionClaim: { attemptId: "delete-1", expiresAt: Date.now() + 60_000 } });
    await expect(refresh({ ...args, asleep: true })).rejects.toMatchObject({ data: { code: "THREAD_MACHINE_DELETING" } });
    expect(start).not.toHaveBeenCalled();
  });
});

describe("provisioning a thread whose machine did not answer", () => {
  const DELETED = "threads:markThreadMachineDeletedInternal";
  const provision = () => {
    let thread: Record<string, unknown> = { ...args, title: "Fix bug", baseBranch: "main", sandboxId: "machine-1", worktreeStatus: "ready", worktreePath: "/home/user/app", featureBranch: "autopr/fix", headSha: "abc" };
    const ctx = fakeActionCtx((name) => {
      if (name === "threads:getWorktreeContextInternal") return { project: { projectId: "project-1", repoName: "app", defaultBranch: "main" }, thread };
      if (name === "projects:getMachineEnvironmentInternal") return { project: { revision: 0, variables: [] }, thread: { revision: 0, variables: [] } };
      if (name === "threads:reserveWorktreeInternal") return { acquired: true };
      if (name === DELETED) thread = { ...args, title: "Fix bug", baseBranch: "main", worktreeStatus: "pending" };
      return true;
    }, "owner");
    return { ctx, result: handlerOf(provisionThreadMachine)(ctx, args) };
  };

  beforeEach(() => {
    status.mockReset();
    destroy.mockImplementation(() => Effect.void);
    create.mockReset();
    create.mockImplementation(() => Effect.succeed({
      ...fakeHandle({ id: "machine-2" }),
      attach: Effect.succeed({ files: { read: async () => "" } } as unknown as SdkSandboxHandle),
    }));
  });

  it("creates a new machine once Boat says the old one is gone", async () => {
    status.mockImplementation(() => Effect.succeed({ status: "unknown", rawState: "deleted" }));
    await expect(provision().result).resolves.toMatchObject({ status: "claimed", sandboxId: "machine-2" });
    expect(create).toHaveBeenCalledOnce();
  });

  it("keeps the machine and creates nothing during a Boat outage", async () => {
    status.mockImplementation(() => Effect.fail(new SandboxError({ reason: new SandboxProviderFailure({ message: "Boat is down." }) })));
    const { ctx, result } = provision();
    await expect(result).rejects.toMatchObject({ data: { code: "SANDBOX_STATUS_FAILED" } });
    expect(create).not.toHaveBeenCalled();
    expect(mutationNames(ctx)).not.toContain(DELETED);
  });
});

describe("removing a project", () => {
  it("deletes every machine of a project with many threads before the project itself", async () => {
    const { db } = fakeDb({
      projects: [{ projectId: "project-1", authorId: "owner", sandboxId: "project-machine" }],
      threads: Array.from({ length: 450 }, (_, index) => ({
        projectId: "project-1", authorId: "owner", threadId: `thread-${index}`, ...(index % 150 === 0 ? { sandboxId: `machine-${index}` } : {}),
      })),
    });
    const deleted: string[] = [];
    destroy.mockImplementation((sandboxId) => Effect.sync(() => void deleted.push(sandboxId)));
    const ctx = fakeActionCtx((name, input) => {
      if (name === "projects:listMachinesForRemovalInternal") return handlerOf(listMachinesForRemovalInternal)({ db }, input as never);
      if (name === "projects:removeInternal") deleted.push("project");
      return null;
    }, "owner");
    await handlerOf(removeWithSandbox)(ctx, { projectId: "project-1" });
    expect(deleted).toEqual(["machine-0", "machine-150", "machine-300", "project-machine", "project"]);
    expect(ctx.runQuery).toHaveBeenCalledTimes(3);
  });
});
