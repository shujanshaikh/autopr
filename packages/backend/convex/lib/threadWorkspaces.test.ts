import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { vi } from "vite-plus/test";

import { SandboxError, SandboxProviderFailure, type Sandboxes } from "@autopr/agent/sandbox";

import { actionContext, fakeActionCtx, fakeHandle, fakeSandboxes, mutationNames } from "./effect.test-helper";
import { ThreadWorkspaces } from "./threadWorkspaces";

const project = {
  projectId: "project-1",
  sandboxStatus: "ready",
  sandboxId: "sandbox-1",
  sandboxProvider: "daytona",
  repoName: "repo",
  defaultBranch: "main",
};
const thread = { threadId: "thread-1", title: "Fix bug", workspaceMode: "worktree", baseBranch: "main", worktreeStatus: "pending" };
const key = { authorId: "author-1", projectId: "project-1", threadId: "thread-1" };

const repository = "/home/repo";
const snapshot = { snapshotId: "sn_setup", provider: "daytona", setupHash: "abc", createdAt: 1 };
const machineHandle = { ...fakeHandle(), id: "thread-sandbox-1" };
const machine = { sandboxId: "thread-sandbox-1", sandboxProvider: "daytona", worktreePath: repository, featureBranch: "x" };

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
  const layer = ThreadWorkspaces.layer.pipe(
    Layer.provide(fakeSandboxes({
      sdk: sdk as never,
      overrides: { snapshotCapable: () => Effect.succeed(true), ...options.sandboxes },
    }).layer),
    Layer.provideMerge(actionContext(ctx)),
  );
  return { ctx, commands, layer };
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

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      provider: "daytona", snapshot: "sn_setup", autoDeleteMinutes: 14 * 24 * 60, inheritEnvFrom: "sandbox-1",
    }));
    expect(result).toMatchObject({
      status: "claimed", sandboxId: "thread-sandbox-1", sandboxProvider: "daytona", worktreePath: repository, baseBranch: "main",
    });
    expect(commands).toEqual([]);
    expect(mutationNames(ctx)).toEqual([
      "threads:reserveWorktreeInternal",
      "sandboxCosts:upsertWhenSandboxReadyInternal",
      "threads:recordThreadMachineInternal",
    ]);
    expect(result).toMatchObject({ created: true });
  }));

  it.effect("boots a fresh machine when the snapshot cannot boot, and when there is none", () => Effect.gen(function* () {
    const failed = new SandboxError({ provider: "daytona", reason: new SandboxProviderFailure({ message: "snapshot gone" }) });
    const create = vi.fn((options: { snapshot?: string }) => options.snapshot ? Effect.fail(failed) : Effect.succeed(machineHandle));
    const withSnapshot = setup(ok, {}, { project: { setupSnapshot: snapshot }, sandboxes: { create } });
    const withoutSnapshot = setup(ok, {}, { project: { sandboxProvider: "boat" }, sandboxes: { create } });

    expect(yield* provision(withSnapshot.layer)).toMatchObject({ status: "claimed", sandboxId: "thread-sandbox-1" });
    expect(yield* provision(withoutSnapshot.layer)).toMatchObject({ status: "claimed", sandboxId: "thread-sandbox-1" });

    expect(create.mock.calls.map(([options]) => options.snapshot)).toEqual(["sn_setup", undefined, undefined]);
  }));

  it.effect("ignores a snapshot from another provider", () => Effect.gen(function* () {
    const create = vi.fn(() => Effect.succeed(machineHandle));
    const { layer } = setup(ok, {}, { project: { setupSnapshot: { ...snapshot, provider: "e2b" } }, sandboxes: { create } });

    yield* provision(layer);

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ snapshot: undefined }));
  }));

  it.effect("never boots a snapshot on a provider that cannot snapshot", () => Effect.gen(function* () {
    const create = vi.fn(() => Effect.succeed(machineHandle));
    const { layer } = setup(ok, {}, {
      project: { sandboxProvider: "freestyle", setupSnapshot: { ...snapshot, provider: "freestyle" } },
      sandboxes: { create, snapshotCapable: () => Effect.succeed(false) },
    });

    yield* provision(layer);

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ snapshot: undefined }));
  }));

  it.effect("reuses the machine the reservation found, not the one an older read saw", () => Effect.gen(function* () {
    const create = vi.fn(() => Effect.succeed(machineHandle));
    const { ctx, layer } = setup(ok, { worktreeStatus: "failed" }, {
      reservation: { acquired: true, sandboxId: "existing", sandboxProvider: "daytona" },
      sandboxes: { create },
    });

    expect(yield* provision(layer)).toMatchObject({ status: "claimed", sandboxId: "existing", created: false });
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

  it.effect("deletes the new machine and stops its cost row when the thread can no longer record it", () => Effect.gen(function* () {
    const remove = vi.fn(() => Effect.void);
    const { ctx, layer } = setup(ok, {}, { recorded: false, sandboxes: { create: () => Effect.succeed(machineHandle), delete: remove } });

    const error = yield* provision(layer).pipe(Effect.flip);

    expect(error).toMatchObject({ code: "THREAD_WORKTREE_PROVISION_FAILED" });
    expect(remove).toHaveBeenCalledWith({ provider: "daytona", sandboxId: "thread-sandbox-1" });
    expect(mutationNames(ctx)).toContain("sandboxCosts:markPendingFinalizationInternal");
    expect(mutationNames(ctx).slice(-1)[0]).toBe("threads:markWorktreeFailedInternal");
  }));

  it.effect("writes the project's current E2B environment manifest into a new E2B machine", () => Effect.gen(function* () {
    const written: Array<[string, string]> = [];
    const e2bHandle = {
      ...fakeHandle({ provider: "e2b" }),
      id: "thread-e2b",
      nativeShell: {
        ...fakeHandle().nativeShell,
        writeFile: (path: string, contents: string) => Effect.sync(() => {
          written.push([path, contents]);
        }),
      },
    };
    const { layer } = setup(ok, {}, {
      project: {
        sandboxProvider: "e2b",
        sandboxSecrets: [{ envName: "API_KEY", secretId: "s1", secretName: "autopr-api-key-2", hosts: [], updatedAt: 1 }],
      },
      sandboxes: { create: () => Effect.succeed(e2bHandle), connect: () => Effect.succeed({ sandbox: e2bHandle, sdk: {} as never }) },
    });

    yield* provision(layer);

    expect(written).toEqual([["/home/autopr/.autopr/environment.json", JSON.stringify({ API_KEY: "autopr-api-key-2" })]]);
  }));
});

describe("thread workspace resolution", () => {
  it.effect("refuses a machine thread until its checkout is ready", () => Effect.gen(function* () {
    const { layer } = setup(ok, { ...machine, worktreeStatus: "provisioning" });

    const error = yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve(key)).pipe(Effect.provide(layer), Effect.flip);

    expect(error).toMatchObject({ code: "THREAD_WORKSPACE_NOT_READY" });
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
    expect(remove).toHaveBeenCalledWith({ provider: "daytona", sandboxId: "thread-sandbox-1" });
    expect(mutationNames(ctx)).toEqual([
      "threads:claimThreadMachineDeletionInternal",
      "sandboxCosts:markPendingFinalizationInternal",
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
