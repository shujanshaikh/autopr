import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { vi } from "vite-plus/test";

import { SandboxError, SandboxNotFound, SandboxProviderFailure, type Sandboxes, type SdkSandboxHandle } from "@autopr/agent/sandbox";

import { actionContext, fakeActionCtx, fakeHandle, fakeSandboxes, mutationNames } from "./effect.test-helper";
import { SandboxEnvironmentUpdates } from "./sandboxEnvironmentUpdates";
import { ThreadWorkspaces } from "./threadWorkspaces";

const project = {
  projectId: "project-1",
  repoName: "repo",
  defaultBranch: "main",
};
const thread = { threadId: "thread-1", title: "Fix bug", baseBranch: "main", worktreeStatus: "pending" };
const key = { authorId: "author-1", projectId: "project-1", threadId: "thread-1" };

const repository = "/home/user/repo";
const snapshot = { snapshotId: "autopr-setup", setupHash: "abc", createdAt: 1 };
const machineHandle = { ...fakeHandle({ id: "thread-sandbox-1" }), attach: Effect.succeed({} as SdkSandboxHandle) };
const machine = { sandboxId: "thread-sandbox-1", worktreePath: repository, featureBranch: "x" };

function setup(
  run: (command: string) => { exitCode: number; stdout?: string; stderr?: string },
  worktree: object = {},
  options: {
    project?: object;
    sandboxes?: Partial<Sandboxes["Service"]>;
    reservation?: object;
    recorded?: boolean;
    forkSource?: { sandboxId: string };
    threads?: Record<string, object>;
  } = {},
) {
  const ctx = fakeActionCtx((name, args) => {
    if (name === "threads:getWorktreeContextInternal") {
      const threadId = args.threadId as string;
      return { project: { ...project, ...options.project }, thread: { ...thread, ...worktree, threadId, ...options.threads?.[threadId] } };
    }
    if (name === "threads:forkSourceMachineInternal") return options.forkSource ?? null;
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
  const sync = vi.fn(() => Effect.void);
  const layer = ThreadWorkspaces.layer.pipe(
    Layer.provide(fakeSandboxes({ sdk: sdk as never, overrides: { ...options.sandboxes } }).layer),
    Layer.provide(Layer.mock(SandboxEnvironmentUpdates)({ sync })),
    Layer.provideMerge(actionContext(ctx)),
  );
  return { ctx, commands, layer, sync };
}

const ok = () => ({ exitCode: 0 });
const mutationArgs = (ctx: ReturnType<typeof fakeActionCtx>, name: string) =>
  ctx.runMutation.mock.calls.find((_, index) => mutationNames(ctx)[index] === name)?.[1];
const provision = (layer: ReturnType<typeof setup>["layer"]) =>
  ThreadWorkspaces.use((workspaces) => workspaces.provision(key)).pipe(Effect.provide(layer));

describe("thread machine provisioning", () => {
  it.effect("boots a fresh machine when the snapshot cannot boot, and when there is none", () => Effect.gen(function* () {
    const failed = new SandboxError({ reason: new SandboxProviderFailure({ message: "snapshot gone" }) });
    const create = vi.fn((options: { snapshot?: string }) => options.snapshot ? Effect.fail(failed) : Effect.succeed(machineHandle));
    const connect = vi.fn(() => Effect.die(new Error("a new machine is already connected")));
    const withSnapshot = setup(ok, {}, { project: { setupSnapshot: snapshot }, sandboxes: { create, connect } });
    const withoutSnapshot = setup(ok, {}, { sandboxes: { create, connect } });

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

  it.effect("keeps a retired shared-machine thread on its pull request's branch", () => Effect.gen(function* () {
    const create = vi.fn(() => Effect.succeed(machineHandle));
    const { ctx, layer } = setup(ok, { worktreeStatus: undefined, pullRequest: { number: 7, url: "u", branch: "autopr/fix-login" } }, { sandboxes: { create } });

    const result = yield* provision(layer);

    expect(result).toMatchObject({ status: "claimed", featureBranch: "autopr/fix-login" });
    expect(mutationArgs(ctx, "threads:reserveWorktreeInternal")).toMatchObject({ featureBranch: "autopr/fix-login" });
  }));

  it.effect("never provisions a machine for a side thread", () => Effect.gen(function* () {
    const create = vi.fn(() => Effect.succeed(machineHandle));
    const { ctx, layer } = setup(ok, { parentThreadId: "parent-1" }, { sandboxes: { create } });

    const error = yield* provision(layer).pipe(Effect.flip);

    expect(error).toMatchObject({ code: "THREAD_WORKTREE_NOT_ENABLED" });
    expect(create).not.toHaveBeenCalled();
    expect(ctx.runMutation).not.toHaveBeenCalled();
  }));

  it.effect("deletes the new machine when the thread can no longer record it", () => Effect.gen(function* () {
    const remove = vi.fn(() => Effect.void);
    const { ctx, layer } = setup(ok, {}, { recorded: false, sandboxes: { create: () => Effect.succeed(machineHandle), delete: remove } });

    const error = yield* provision(layer).pipe(Effect.flip);

    expect(error).toMatchObject({ code: "THREAD_WORKTREE_PROVISION_FAILED" });
    expect(remove).toHaveBeenCalledExactlyOnceWith("thread-sandbox-1");
    expect(mutationNames(ctx).slice(-1)[0]).toBe("threads:markWorktreeFailedInternal");
  }));

  it.effect("fails a machine whose environment could not be brought up to date", () => Effect.gen(function* () {
    const { layer, sync } = setup(ok, {}, {
      project: { sandboxEnvironmentVariables: [{ envName: "API_KEY", updatedAt: 1 }] },
      sandboxes: {
        create: () => Effect.succeed(machineHandle),
        connect: () => Effect.succeed({ sandbox: machineHandle, sdk: {} as never }),
      },
    });
    sync.mockReturnValue(Effect.fail(new SandboxError({ reason: new SandboxProviderFailure({ message: "down" }) })) as never);

    const error = yield* provision(layer).pipe(Effect.flip);

    expect(error).toMatchObject({ code: "THREAD_WORKTREE_PROVISION_FAILED" });
    expect(sync).toHaveBeenCalledOnce();
  }));
});

describe("a forked thread's first machine", () => {
  const forked = { createdAt: 500, forkedFrom: { threadId: "source", messageId: "a1", repliedAt: 1 } };
  const forkSource = { sandboxId: "source-machine" };
  const attached = (run: (command: string) => { exitCode: number }) => {
    const write = vi.fn(async (_files: Record<string, string>) => {});
    const sdk = {
      files: { write },
      run: async (command: string) => ({ stdout: "", stderr: "", output: "", timedOut: false, ...run(command) }),
    } as unknown as SdkSandboxHandle;
    return { write, handle: { ...machineHandle, attach: Effect.succeed(sdk) } };
  };

  it.effect("copies the source's machine and drops the source's variables before loading its own", () => Effect.gen(function* () {
    const create = vi.fn(() => Effect.succeed(machineHandle));
    const copy = attached(ok);
    const fork = vi.fn(() => Effect.succeed(copy.handle));
    const { layer, sync } = setup(ok, forked, { forkSource, sandboxes: { create, fork } });
    sync.mockImplementation(() => Effect.sync(() => expect(Object.values(copy.write.mock.calls[0]![0])[0]).toBe("{}")));

    expect(yield* provision(layer)).toMatchObject({ status: "claimed", sandboxId: "thread-sandbox-1" });

    expect(fork).toHaveBeenCalledExactlyOnceWith("source-machine", { labels: { "autopr-project-id": "project-1" }, since: 500 });
    expect(create).not.toHaveBeenCalled();
    expect(sync).toHaveBeenCalledOnce();
  }));

  it.effect("boots a fresh machine when the source's is gone, and when the fork already had one", () => Effect.gen(function* () {
    const create = vi.fn(() => Effect.succeed(machineHandle));
    const fork = vi.fn(() => Effect.fail(new SandboxError({ reason: new SandboxNotFound({ message: "gone" }) })));
    yield* provision(setup(ok, forked, { forkSource, sandboxes: { create, fork } }).layer);
    expect(fork).toHaveBeenCalledOnce();
    yield* provision(setup(ok, { ...forked, headSha: "abc" }, { forkSource, sandboxes: { create, fork } }).layer);
    yield* provision(setup(ok, forked, { sandboxes: { create, fork } }).layer);
    expect(fork).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledTimes(3);
  }));

  it.effect("fails instead of starting from other code when the copy fails, and deletes a copy that kept the source's variables", () => Effect.gen(function* () {
    const create = vi.fn(() => Effect.succeed(machineHandle));
    const down = vi.fn(() => Effect.fail(new SandboxError({ reason: new SandboxProviderFailure({ message: "down" }) })));
    expect(yield* provision(setup(ok, forked, { forkSource, sandboxes: { create, fork: down } }).layer).pipe(Effect.flip))
      .toMatchObject({ code: "THREAD_WORKTREE_PROVISION_FAILED", message: "down" });

    const remove = vi.fn(() => Effect.void);
    const copy = attached(() => ({ exitCode: 1 }));
    yield* provision(setup(ok, forked, { forkSource, sandboxes: { create, fork: () => Effect.succeed(copy.handle), delete: remove } }).layer).pipe(Effect.flip);
    expect(remove).toHaveBeenCalledExactlyOnceWith("thread-sandbox-1");
    expect(create).not.toHaveBeenCalled();
  }));
});

describe("thread workspace resolution", () => {
  it.effect("resolves a side thread to its parent's ready machine", () => Effect.gen(function* () {
    const connect = vi.fn(() => Effect.succeed({ sandbox: machineHandle, sdk: {} as never }));
    const { layer, sync } = setup(ok, {}, {
      threads: {
        "thread-1": { parentThreadId: "parent-1" },
        "parent-1": { ...machine, worktreeStatus: "ready", headSha: "abc123" },
      },
      sandboxes: { connect },
    });

    const workspace = yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve(key)).pipe(Effect.provide(layer));
    const directory = yield* ThreadWorkspaces.use((workspaces) => workspaces.terminalDirectory(key)).pipe(Effect.provide(layer));

    expect(workspace).toMatchObject({ worktreePath: repository, featureBranch: "x", headSha: "abc123" });
    expect(directory).toBe(repository);
    expect(connect).toHaveBeenCalledWith({ sandboxId: "thread-sandbox-1" });
    expect(sync).toHaveBeenCalledWith("author-1", { projectId: "project-1", threadId: "parent-1" }, expect.anything());
  }));
});

describe("thread machine deletion", () => {
  const ready = { ...machine, worktreeStatus: "ready", headSha: "abc123" };

  it.effect("claims, checks and deletes a clean thread machine", () => Effect.gen(function* () {
    const remove = vi.fn(() => Effect.void);
    const { ctx, layer } = setup((command) => ({ exitCode: 0, stdout: command.includes("rev-list") ? "0\n" : "" }), ready, {
      sandboxes: { delete: remove },
    });

    const result = yield* ThreadWorkspaces.use((workspaces) => workspaces.cleanup(key)).pipe(Effect.provide(layer));

    expect(result).toEqual({ removed: true, branchPreserved: false });
    expect(remove).toHaveBeenCalledWith("thread-sandbox-1");
    expect(mutationNames(ctx)).toEqual([
      "threads:claimThreadMachineDeletionInternal",
      "threads:markWorktreeCleanedInternal",
    ]);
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

  it.effect("deletes a merged machine without counting the pull request's own commits as unpushed, and keeps the thread usable", () => Effect.gen(function* () {
    const remove = vi.fn(() => Effect.void);
    const { commands, ctx, layer } = setup((command) => ({ exitCode: 0, stdout: command.includes("rev-list") ? "0\n" : "" }), ready, {
      sandboxes: { delete: remove },
    });
    const deleteMerged = (sandboxId: string) =>
      ThreadWorkspaces.use((workspaces) => workspaces.deleteMerged(key, { sandboxId, headSha: "abc123" })).pipe(Effect.provide(layer));

    yield* deleteMerged("replaced-sandbox");
    expect(remove).not.toHaveBeenCalled();

    yield* deleteMerged("thread-sandbox-1");
    expect(commands).toContainEqual(expect.stringContaining("rev-list --count HEAD --branches --glob='refs/stas[h]' --not --remotes --ignore-missing 'abc123'"));
    expect(remove).toHaveBeenCalledExactlyOnceWith("thread-sandbox-1");
    expect(mutationNames(ctx)).toEqual(["threads:claimThreadMachineDeletionInternal", "threads:markThreadMachineDeletedInternal"]);
    expect(mutationArgs(ctx, "threads:markThreadMachineDeletedInternal")?.attemptId)
      .toBe(mutationArgs(ctx, "threads:claimThreadMachineDeletionInternal")?.attemptId);
  }));

  it.effect("leaves a merged machine whose checkout failed, because its work cannot be checked", () => Effect.gen(function* () {
    const remove = vi.fn(() => Effect.void);
    const { layer } = setup(ok, { ...ready, worktreeStatus: "failed" }, { sandboxes: { delete: remove } });

    yield* ThreadWorkspaces.use((workspaces) =>
      workspaces.deleteMerged(key, { sandboxId: "thread-sandbox-1", headSha: "abc123" })).pipe(Effect.provide(layer));

    expect(remove).not.toHaveBeenCalled();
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
