import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { vi } from "vite-plus/test";

import { SandboxError, SandboxProviderFailure, type Sandboxes } from "@autopr/agent/sandbox";

import { actionContext, fakeActionCtx, fakeHandle, fakeSandboxes, mutationNames } from "./effect.test-helper";
import { SandboxEnvironmentUpdates } from "./sandboxEnvironmentUpdates";
import { ThreadWorkspaces } from "./threadWorkspaces";

const project = {
  projectId: "project-1",
  sandboxStatus: "ready",
  sandboxId: "sandbox-1",
  repoName: "repo",
  defaultBranch: "main",
};
const thread = { threadId: "thread-1", title: "Fix bug", workspaceMode: "worktree", baseBranch: "main", worktreeStatus: "pending" };
const key = { authorId: "author-1", projectId: "project-1", threadId: "thread-1" };

const repository = "/home/user/repo";
const snapshot = { snapshotId: "autopr-setup", setupHash: "abc", createdAt: 1 };
const machineHandle = fakeHandle({ id: "thread-sandbox-1" });
const machine = { sandboxId: "thread-sandbox-1", worktreePath: repository, featureBranch: "x" };

function setup(
  run: (command: string) => { exitCode: number; stdout?: string; stderr?: string },
  worktree: object = {},
  options: { project?: object; sandboxes?: Partial<Sandboxes["Service"]>; reservation?: object; recorded?: boolean } = {},
) {
  const ctx = fakeActionCtx((name) => {
    if (name === "threads:getWorktreeContextInternal") return { project: { ...project, ...options.project }, thread: { ...thread, ...worktree } };
    if (name === "threads:reserveWorktreeInternal") return options.reservation ?? { acquired: true };
    if (name === "threads:recordThreadMachineInternal") return options.recorded ?? true;
    return true;
  });
  const commands: string[] = [];
  const sdk = {
    run: vi.fn(async (command: string) => {
      commands.push(command);
      return { stdout: "", stderr: "", output: "", timedOut: false, ...run(command) };
    }),
  };
  const copy = vi.fn(() => Effect.void);
  const layer = ThreadWorkspaces.layer.pipe(
    Layer.provide(fakeSandboxes({ sdk: sdk as never, overrides: options.sandboxes }).layer),
    Layer.provide(Layer.mock(SandboxEnvironmentUpdates)({ copy })),
    Layer.provideMerge(actionContext(ctx)),
  );
  return { ctx, commands, layer, copy };
}

const ok = () => ({ exitCode: 0 });
const mutationArgs = (ctx: ReturnType<typeof fakeActionCtx>, name: string) =>
  ctx.runMutation.mock.calls.find((_, index) => mutationNames(ctx)[index] === name)?.[1];
const provision = (layer: ReturnType<typeof setup>["layer"]) =>
  ThreadWorkspaces.use((workspaces) => workspaces.provision(key)).pipe(Effect.provide(layer));

describe("thread machine provisioning", () => {
  it.effect("boots the thread's own machine from the setup snapshot and leaves Git to the caller", () => Effect.gen(function* () {
    const create = vi.fn(() => Effect.succeed(machineHandle));
    const { ctx, commands, layer } = setup(ok, {}, { project: { setupSnapshot: snapshot }, sandboxes: { create } });

    const result = yield* provision(layer);

    expect(create).toHaveBeenCalledWith({ snapshot: "autopr-setup", labels: { "autopr-project-id": "project-1" } });
    expect(result).toEqual({
      status: "claimed",
      attemptId: expect.any(String),
      sandboxId: "thread-sandbox-1",
      worktreePath: repository,
      baseBranch: "main",
      featureBranch: expect.any(String),
    });
    expect(commands).toEqual([]);
    expect(mutationNames(ctx)).toEqual([
      "threads:reserveWorktreeInternal",
      "sandboxCosts:upsertWhenSandboxReadyInternal",
      "threads:recordThreadMachineInternal",
    ]);
  }));

  it.effect("boots a fresh machine when the snapshot cannot boot, and when there is none", () => Effect.gen(function* () {
    const failed = new SandboxError({ reason: new SandboxProviderFailure({ message: "snapshot gone" }) });
    const create = vi.fn((options: { snapshot?: string }) => options.snapshot ? Effect.fail(failed) : Effect.succeed(machineHandle));
    const withSnapshot = setup(ok, {}, { project: { setupSnapshot: snapshot }, sandboxes: { create } });
    const withoutSnapshot = setup(ok, {}, { sandboxes: { create } });

    expect(yield* provision(withSnapshot.layer)).toMatchObject({ status: "claimed", sandboxId: "thread-sandbox-1" });
    expect(yield* provision(withoutSnapshot.layer)).toMatchObject({ status: "claimed", sandboxId: "thread-sandbox-1" });

    expect(create.mock.calls.map(([options]) => options.snapshot)).toEqual(["autopr-setup", undefined, undefined]);
  }));

  it.effect("reuses the machine the reservation found, not the one an older read saw", () => Effect.gen(function* () {
    const create = vi.fn(() => Effect.succeed(machineHandle));
    const { ctx, layer } = setup(ok, { worktreeStatus: "failed" }, {
      reservation: { acquired: true, sandboxId: "existing" },
      sandboxes: { create },
    });

    expect(yield* provision(layer)).toMatchObject({ status: "claimed", sandboxId: "existing" });
    expect(create).not.toHaveBeenCalled();
    expect(mutationNames(ctx)).toEqual(["threads:reserveWorktreeInternal"]);
  }));

  it.effect("reports a machine another request is preparing", () => Effect.gen(function* () {
    const create = vi.fn(() => Effect.succeed(machineHandle));
    const { layer } = setup(ok, {}, { reservation: { acquired: false }, sandboxes: { create } });

    expect(yield* provision(layer)).toEqual({ status: "provisioning" });
    expect(create).not.toHaveBeenCalled();
  }));

  it.effect("returns a ready machine without touching the provider", () => Effect.gen(function* () {
    const create = vi.fn(() => Effect.succeed(machineHandle));
    const { ctx, layer } = setup(ok, { ...machine, worktreeStatus: "ready", headSha: "abc123" }, { sandboxes: { create } });

    expect(yield* provision(layer)).toMatchObject({ status: "ready", workspace: { worktreePath: repository, headSha: "abc123" } });
    expect(mutationNames(ctx)).toEqual([]);
  }));

  it.effect("brings a ready machine's environment up to date once, only when the project's variables changed", () => Effect.gen(function* () {
    const variables = [{ envName: "API_KEY", updatedAt: 2 }];
    const connect = () => Effect.succeed({ sandbox: machineHandle, sdk: {} as never });
    const ready = { ...machine, worktreeStatus: "ready", headSha: "abc123" };
    const stale = setup(ok, { ...ready, sandboxEnvironmentVersion: "API_KEY:1" }, {
      project: { sandboxEnvironmentVariables: variables },
      sandboxes: { connect },
    });
    const current = setup(ok, { ...ready, sandboxEnvironmentVersion: "API_KEY:2" }, {
      project: { sandboxEnvironmentVariables: variables },
      sandboxes: { connect },
    });

    expect(yield* provision(stale.layer)).toMatchObject({ status: "ready" });
    expect(stale.copy).toHaveBeenCalledWith("sandbox-1", expect.objectContaining({ sandbox: machineHandle }));
    expect(mutationArgs(stale.ctx, "threads:recordThreadMachineEnvironmentInternal")).toEqual({
      threadId: "thread-1",
      sandboxId: "thread-sandbox-1",
      version: "API_KEY:2",
    });

    yield* provision(current.layer);
    expect(current.copy).not.toHaveBeenCalled();
  }));

  it.effect("deletes the new machine and stops its cost row when the thread can no longer record it", () => Effect.gen(function* () {
    const remove = vi.fn(() => Effect.void);
    const { ctx, layer } = setup(ok, {}, { recorded: false, sandboxes: { create: () => Effect.succeed(machineHandle), delete: remove } });

    const error = yield* provision(layer).pipe(Effect.flip);

    expect(error).toMatchObject({ code: "THREAD_WORKTREE_PROVISION_FAILED" });
    expect(remove).toHaveBeenCalledWith("thread-sandbox-1");
    expect(mutationNames(ctx)).toContain("sandboxCosts:markPendingFinalizationInternal");
    expect(mutationNames(ctx).slice(-1)[0]).toBe("threads:markWorktreeFailedInternal");
  }));

  it.effect("copies the project's environment variables onto a new machine", () => Effect.gen(function* () {
    const { layer, copy } = setup(ok, {}, {
      project: { sandboxEnvironmentVariables: [{ envName: "API_KEY", updatedAt: 1 }] },
      sandboxes: {
        create: () => Effect.succeed(machineHandle),
        connect: () => Effect.succeed({ sandbox: machineHandle, sdk: {} as never }),
      },
    });

    yield* provision(layer);

    expect(copy).toHaveBeenCalledWith("sandbox-1", expect.objectContaining({ sandbox: machineHandle, workDir: "/home/user" }));
  }));

  it.effect("fails a new machine whose environment could not be copied, even if an old machine had it", () => Effect.gen(function* () {
    const { ctx, layer, copy } = setup(ok, { sandboxEnvironmentVersion: "API_KEY:1" }, {
      project: { sandboxEnvironmentVariables: [{ envName: "API_KEY", updatedAt: 1 }] },
      sandboxes: {
        create: () => Effect.succeed(machineHandle),
        connect: () => Effect.succeed({ sandbox: machineHandle, sdk: {} as never }),
      },
    });
    copy.mockReturnValue(Effect.fail(new SandboxError({ reason: new SandboxProviderFailure({ message: "down" }) })) as never);

    const error = yield* provision(layer).pipe(Effect.flip);

    expect(error).toMatchObject({ code: "THREAD_WORKTREE_PROVISION_FAILED" });
    expect(copy).toHaveBeenCalledOnce();
    expect(mutationNames(ctx)).not.toContain("threads:recordThreadMachineEnvironmentInternal");
  }));

  it.effect("skips the copy when the project has no environment variables", () => Effect.gen(function* () {
    const { layer, copy } = setup(ok, {}, { sandboxes: { create: () => Effect.succeed(machineHandle) } });
    yield* provision(layer);
    expect(copy).not.toHaveBeenCalled();
  }));
});

describe("thread workspace resolution", () => {
  it.effect("refuses a machine thread until its checkout is ready", () => Effect.gen(function* () {
    const { layer } = setup(ok, { ...machine, worktreeStatus: "provisioning" });

    const error = yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve(key)).pipe(Effect.provide(layer), Effect.flip);

    expect(error).toMatchObject({ code: "THREAD_WORKSPACE_NOT_READY" });
  }));

  it.effect("brings the environment up to date before opening a thread terminal", () => Effect.gen(function* () {
    const { layer, copy } = setup(ok, { ...machine, worktreeStatus: "ready", headSha: "abc123", sandboxEnvironmentVersion: "API_KEY:1" }, {
      project: { sandboxEnvironmentVariables: [{ envName: "API_KEY", updatedAt: 2 }] },
      sandboxes: { connect: () => Effect.succeed({ sandbox: machineHandle, sdk: {} as never }) },
    });

    const directory = yield* ThreadWorkspaces.use((workspaces) => workspaces.terminalDirectory(key)).pipe(Effect.provide(layer));

    expect(directory).toBe(repository);
    expect(copy).toHaveBeenCalledWith("sandbox-1", expect.objectContaining({ sandbox: machineHandle }));
  }));
});

describe("thread machine deletion", () => {
  const ready = { ...machine, worktreeStatus: "ready", headSha: "abc123" };

  it.effect("claims, checks and deletes a clean thread machine after recording its final cost", () => Effect.gen(function* () {
    const remove = vi.fn(() => Effect.void);
    const { ctx, layer } = setup((command) => ({ exitCode: 0, stdout: command.includes("rev-list") ? "0\n" : "" }), ready, {
      sandboxes: { delete: remove, usage: () => Effect.succeed({ seconds: 60, dollars: 0.0006, running: false }) },
    });

    const result = yield* ThreadWorkspaces.use((workspaces) => workspaces.cleanup(key)).pipe(Effect.provide(layer));

    expect(result).toEqual({ removed: true, branchPreserved: false });
    expect(remove).toHaveBeenCalledWith("thread-sandbox-1");
    expect(mutationNames(ctx)).toEqual([
      "threads:claimThreadMachineDeletionInternal",
      "sandboxCosts:markPendingFinalizationInternal",
      "threads:markWorktreeCleanedInternal",
    ]);
    expect(mutationArgs(ctx, "sandboxCosts:markPendingFinalizationInternal")).toMatchObject({
      sandboxId: "thread-sandbox-1",
      latestTotalPrice: 0.0006,
    });
  }));

  it.effect("refuses uncommitted or unpushed work and releases its claim", () => Effect.gen(function* () {
    for (const answer of [
      () => ({ exitCode: 0, stdout: " M file.ts\n" }),
      (command: string) => ({ exitCode: 0, stdout: command.includes("rev-list --count HEAD --not --remotes") ? "1\n" : "" }),
    ]) {
      const remove = vi.fn(() => Effect.void);
      const { ctx, layer } = setup(answer, ready, { sandboxes: { delete: remove } });

      const error = yield* ThreadWorkspaces.use((workspaces) => workspaces.cleanup(key)).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toMatchObject({ code: "THREAD_WORKTREE_DIRTY" });
      expect(remove).not.toHaveBeenCalled();
      expect(mutationNames(ctx)).toEqual(["threads:claimThreadMachineDeletionInternal", "threads:releaseThreadMachineDeletionInternal"]);
    }
  }));

  it.effect("claims a thread that has no machine yet, so provisioning cannot bind one behind the delete", () => Effect.gen(function* () {
    const { ctx, layer } = setup(ok, { worktreeStatus: "pending" });

    yield* ThreadWorkspaces.use((workspaces) => workspaces.cleanup(key)).pipe(Effect.provide(layer));

    expect(mutationNames(ctx)).toEqual(["threads:claimThreadMachineDeletionInternal", "threads:markWorktreeCleanedInternal"]);
    expect(mutationArgs(ctx, "threads:claimThreadMachineDeletionInternal")).toMatchObject({ threadId: "thread-1", sandboxId: undefined });
  }));

  it.effect("deletes a machine whose checkout never became ready without reading Git", () => Effect.gen(function* () {
    const remove = vi.fn(() => Effect.void);
    const { commands, layer } = setup(ok, { ...machine, worktreeStatus: "failed" }, { sandboxes: { delete: remove } });

    yield* ThreadWorkspaces.use((workspaces) => workspaces.cleanup(key)).pipe(Effect.provide(layer));

    expect(commands).toEqual([]);
    expect(remove).toHaveBeenCalledOnce();
  }));
});
