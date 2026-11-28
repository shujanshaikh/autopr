import { ConvexError } from "convex/values";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { vi } from "vite-plus/test";

import type { Sandboxes } from "@autopr/agent/sandbox";

import { actionContext, fakeActionCtx, fakeHandle, fakeSandboxes, mutationNames } from "./effect.test-helper";
import { freshCheckoutCommand, ThreadWorkspaces } from "./threadWorkspaces";
import { createThreadWorktreePath } from "./threadWorktree";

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
const snapshot = {
  snapshotId: "autopr-setup-project-1-1", provider: "daytona", setupHash: "abc", baseBranch: "main", baseSha: "abc123", createdAt: 1,
};
const machineHandle = { ...fakeHandle(), id: "thread-sandbox-1" };

function setup(
  run: (command: string) => { exitCode: number; stdout?: string; stderr?: string },
  worktree: object = {},
  options: { project?: object; sandboxes?: Partial<Sandboxes["Service"]>; snapshotBuilding?: boolean } = {},
) {
  const ctx = fakeActionCtx((name) => {
    if (name === "threads:getWorktreeContextInternal") return { project: { ...project, ...options.project }, thread: { ...thread, ...worktree } };
    if (name === "threads:reserveWorktreeInternal") return { acquired: true };
    if (name === "projects:reserveBaseMachineInternal" && options.snapshotBuilding) {
      throw new ConvexError({ code: "PROJECT_SETUP_SNAPSHOT_BUILDING" });
    }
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
    Layer.provide(fakeSandboxes({ sdk: sdk as never, overrides: options.sandboxes }).layer),
    Layer.provideMerge(actionContext(ctx)),
  );
  return { ctx, commands, layer };
}

describe("thread worktrees", () => {
  it.effect("creates the worktree and records it ready", () => Effect.gen(function* () {
    const { ctx, commands, layer } = setup((command) => {
      if (command.includes("show-ref") || command.startsWith("test -e") || command.includes("@{upstream}")) return { exitCode: 1 };
      if (command.includes("rev-parse HEAD")) return { exitCode: 0, stdout: "abc123\n" };
      return { exitCode: 0 };
    });

    const workspace = yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve(key)).pipe(Effect.provide(layer));

    expect(workspace).toMatchObject({ workspaceMode: "worktree", baseBranch: "main", headSha: "abc123", upstreamBranch: undefined });
    expect(commands.some((command) => command.includes("worktree add -b"))).toBe(true);
    expect(mutationNames(ctx)).toEqual([
      "threads:reserveWorktreeInternal",
      "projects:reserveBaseMachineInternal",
      "projects:releaseBaseMachineInternal",
      "projects:reserveBaseMachineInternal",
      "projects:releaseBaseMachineInternal",
      "threads:markWorktreeReadyInternal",
    ]);
  }));

  it.effect("marks a failed provisioning attempt and reports Git's output", () => Effect.gen(function* () {
    const { ctx, layer } = setup((command) => command.includes("worktree prune")
      ? { exitCode: 128, stderr: "fatal: not a git repository" }
      : { exitCode: 0 });

    const error = yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve(key)).pipe(Effect.provide(layer), Effect.flip);

    expect(error).toMatchObject({ code: "THREAD_WORKTREE_PROVISION_FAILED", message: "fatal: not a git repository" });
    expect(mutationNames(ctx).slice(-1)[0]).toBe("threads:markWorktreeFailedInternal");
    expect(ctx.runMutation.mock.calls.slice(-1)[0]![1]).toMatchObject({ error: "fatal: not a git repository" });
  }));

  it.effect("refuses to remove a worktree with uncommitted changes", () => Effect.gen(function* () {
    const worktreePath = createThreadWorktreePath("/home/repo", "repo", "thread-1");
    const { layer } = setup((command) => {
      if (command.includes("worktree list")) return { exitCode: 0, stdout: `worktree ${worktreePath}\nbranch refs/heads/x\n` };
      if (command.includes("status --porcelain")) return { exitCode: 0, stdout: " M file.ts\n" };
      return { exitCode: 0 };
    }, { worktreePath, featureBranch: "x" });

    const error = yield* ThreadWorkspaces.use((workspaces) => workspaces.cleanup(key)).pipe(Effect.provide(layer), Effect.flip);
    expect(error).toMatchObject({ code: "THREAD_WORKTREE_DIRTY" });
  }));

  const gitAnswers = (command: string) => {
    if (command.includes("rev-parse HEAD")) return { exitCode: 0, stdout: "abc123\n" };
    if (command.includes("show-ref") || command.startsWith("test -e") || command.includes("@{upstream}")) return { exitCode: 1 };
    return { exitCode: 0 };
  };
  const mutationArgs = (ctx: ReturnType<typeof fakeActionCtx>, name: string) =>
    ctx.runMutation.mock.calls.find((_, index) => mutationNames(ctx)[index] === name)?.[1];
  const recordedMachine = (ctx: ReturnType<typeof fakeActionCtx>) => mutationArgs(ctx, "threads:recordWorktreeMachineInternal");

  it.effect("boots a thread machine from a fresh setup snapshot and puts its main checkout on the feature branch", () => Effect.gen(function* () {
    const create = vi.fn(() => Effect.succeed(machineHandle));
    const { ctx, commands, layer } = setup((command) => {
      expect(recordedMachine(ctx)).toMatchObject({ machine: { sandboxId: "thread-sandbox-1" } });
      return gitAnswers(command);
    }, {}, {
      project: { setupSnapshot: snapshot, setupSnapshotCheckedAt: Date.now() },
      sandboxes: { create },
    });

    const workspace = yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve(key)).pipe(Effect.provide(layer));

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      provider: "daytona", snapshot: snapshot.snapshotId, autoDeleteMinutes: 14 * 24 * 60, inheritEnvFrom: "sandbox-1",
    }));
    expect(workspace).toMatchObject({ workspaceMode: "worktree", worktreePath: repository, headSha: "abc123" });
    expect(commands.some((command) => command.includes("worktree add"))).toBe(false);
    expect(commands.find((command) => command.includes("checkout -q -B"))).toMatch(/reset -q --hard.*clean -fdq.*checkout -q -B 'autopr\/fix-bug-[^']+' 'main'/);
    expect(recordedMachine(ctx)).toMatchObject({
      worktreePath: repository,
      machine: { sandboxId: "thread-sandbox-1", sandboxProvider: "daytona", sandboxSource: "snapshot", sandboxSync: "base" },
    });
    expect(mutationNames(ctx)).toEqual([
      "threads:reserveWorktreeInternal",
      "threads:recordWorktreeMachineInternal",
      "sandboxCosts:upsertWhenSandboxReadyInternal",
      "threads:markWorktreeReadyInternal",
    ]);
    expect(mutationArgs(ctx, "sandboxCosts:upsertWhenSandboxReadyInternal")).toMatchObject({ threadId: "thread-1", sandboxId: "thread-sandbox-1" });
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
  }));

  it.effect("forks the base machine while no snapshot exists and asks for a snapshot build without waiting for it", () => Effect.gen(function* () {
    const fork = vi.fn(() => Effect.succeed(Option.some(machineHandle)));
    const { ctx, layer } = setup(gitAnswers, {}, { sandboxes: { fork } });

    yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve(key)).pipe(Effect.provide(layer));

    expect(fork).toHaveBeenCalledWith({ provider: "daytona", sandboxId: "sandbox-1" }, expect.objectContaining({ autoDeleteMinutes: 14 * 24 * 60 }));
    expect(recordedMachine(ctx)).toMatchObject({ machine: { sandboxSource: "fork", sandboxSync: "base" } });
    expect(ctx.scheduler.runAfter).toHaveBeenCalledOnce();
  }));

  it.effect("refuses to fork or create a linked worktree while the base machine is reserved for a snapshot", () => Effect.gen(function* () {
    const fork = vi.fn(() => Effect.succeed(Option.some(machineHandle)));
    const { commands, layer } = setup(gitAnswers, {}, { sandboxes: { fork }, snapshotBuilding: true });

    yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve(key)).pipe(Effect.provide(layer), Effect.flip);

    expect(fork).not.toHaveBeenCalled();
    expect(commands).toEqual([]);
  }));

  it.effect("keeps today's shared-machine worktree when the provider can neither boot a snapshot nor fork", () => Effect.gen(function* () {
    const { ctx, commands, layer } = setup(gitAnswers, {}, {
      sandboxes: { fork: () => Effect.succeedNone },
    });

    yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve(key)).pipe(Effect.provide(layer));

    expect(commands.some((command) => command.includes("worktree add -b"))).toBe(true);
    expect(recordedMachine(ctx)).toBeUndefined();
  }));

  it.effect("keeps an E2B thread on the base machine when no snapshot is available", () => Effect.gen(function* () {
    const fork = vi.fn(() => Effect.succeed(Option.some(machineHandle)));
    const { ctx, commands, layer } = setup(gitAnswers, {}, {
      project: { sandboxProvider: "e2b" },
      sandboxes: { fork },
    });

    yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve(key)).pipe(Effect.provide(layer));

    expect(fork).not.toHaveBeenCalled();
    expect(commands.some((command) => command.includes("worktree add -b"))).toBe(true);
    expect(recordedMachine(ctx)).toBeUndefined();
  }));

  it.effect("keeps a historical worktree with no status or head on the project machine", () => Effect.gen(function* () {
    const create = vi.fn(() => Effect.succeed(machineHandle));
    const path = createThreadWorktreePath(repository, "repo", key.threadId);
    const { commands, layer } = setup((command) =>
      command.includes("worktree list") ? { exitCode: 0, stdout: `worktree ${path}\nbranch refs/heads/legacy\n` } : gitAnswers(command),
    { worktreePath: path, featureBranch: "legacy", worktreeStatus: undefined }, {
      project: { setupSnapshot: snapshot },
      sandboxes: { create },
    });

    const resolved = yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve(key)).pipe(Effect.provide(layer));

    expect(resolved).toMatchObject({ worktreePath: path, featureBranch: "legacy", headSha: "abc123" });
    expect(create).not.toHaveBeenCalled();
    expect(commands.some((command) => command.includes("worktree add"))).toBe(false);
  }));

  it.effect("reuses the machine that a previous provisioning attempt recorded", () => Effect.gen(function* () {
    const create = vi.fn(() => Effect.succeed(machineHandle));
    const { ctx, commands, layer } = setup(gitAnswers, {
      worktreePath: repository, worktreeStatus: "failed", sandboxId: "existing", sandboxSource: "snapshot",
      sandboxProvider: "daytona", sandboxSync: "base",
    }, { project: { setupSnapshot: snapshot }, sandboxes: { create } });

    yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve(key)).pipe(Effect.provide(layer));

    expect(create).not.toHaveBeenCalled();
    expect(recordedMachine(ctx)).toBeUndefined();
    expect(commands.some((command) => command.includes("checkout -q -B"))).toBe(true);
  }));

  it.effect("recreates a deleted thread machine and marks its branch for restore from origin", () => Effect.gen(function* () {
    const create = vi.fn(() => Effect.succeed(machineHandle));
    const { ctx, layer } = setup(gitAnswers, {
      sandboxSource: "snapshot", featureBranch: "autopr/fix-bug", worktreePath: repository, worktreeStatus: "pending", headSha: "old",
    }, {
      project: { setupSnapshot: snapshot, setupSnapshotCheckedAt: Date.now() },
      sandboxes: { create },
    });

    yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve(key)).pipe(Effect.provide(layer));

    expect(recordedMachine(ctx)).toMatchObject({ worktreePath: repository, machine: { sandboxId: "thread-sandbox-1", sandboxSync: "restore" } });
  }));

  it.effect("deletes a clean thread machine with its thread and stops its cost row", () => Effect.gen(function* () {
    const remove = vi.fn(() => Effect.void);
    const { ctx, layer } = setup((command) => ({ exitCode: 0, stdout: command.includes("rev-list") ? "0\n" : "" }), {
      sandboxSource: "snapshot", sandboxId: "thread-sandbox-1", sandboxProvider: "daytona", worktreePath: repository, featureBranch: "x",
    }, { sandboxes: { delete: remove } });

    const result = yield* ThreadWorkspaces.use((workspaces) => workspaces.cleanup(key)).pipe(Effect.provide(layer));

    expect(result).toEqual({ removed: true, branchPreserved: false });
    expect(remove).toHaveBeenCalledWith({ provider: "daytona", sandboxId: "thread-sandbox-1" });
    expect(mutationNames(ctx)).toEqual(["threads:touchThreadMachineInternal", "sandboxCosts:markPendingFinalizationInternal", "threads:markWorktreeCleanedInternal"]);
  }));

  it.effect("refuses to delete a thread machine with uncommitted changes", () => Effect.gen(function* () {
    const remove = vi.fn(() => Effect.void);
    const { layer } = setup(() => ({ exitCode: 0, stdout: " M file.ts\n" }), {
      sandboxSource: "snapshot", sandboxId: "thread-sandbox-1", sandboxProvider: "daytona", worktreePath: repository, featureBranch: "x",
    }, { sandboxes: { delete: remove } });

    const error = yield* ThreadWorkspaces.use((workspaces) => workspaces.cleanup(key)).pipe(Effect.provide(layer), Effect.flip);

    expect(error).toMatchObject({ code: "THREAD_WORKTREE_DIRTY" });
    expect(remove).not.toHaveBeenCalled();
  }));

  it.effect("refuses to delete a clean thread machine with unpushed commits", () => Effect.gen(function* () {
    const remove = vi.fn(() => Effect.void);
    const { layer } = setup((command) => ({
      exitCode: 0, stdout: command.includes("rev-list --count HEAD --not --remotes") ? "1\n" : "",
    }), {
      sandboxSource: "snapshot", sandboxId: "thread-sandbox-1", sandboxProvider: "daytona", worktreePath: repository, featureBranch: "x",
    }, { sandboxes: { delete: remove } });

    const error = yield* ThreadWorkspaces.use((workspaces) => workspaces.cleanup(key)).pipe(Effect.provide(layer), Effect.flip);

    expect(error).toMatchObject({ code: "THREAD_WORKTREE_DIRTY" });
    expect(remove).not.toHaveBeenCalled();
  }));

  it.effect("deletes the new machine and stops its cost row when the thread can no longer record it", () => Effect.gen(function* () {
    const remove = vi.fn(() => Effect.void);
    const ctx = fakeActionCtx((name) => {
      if (name === "threads:getWorktreeContextInternal") return { project: { ...project, setupSnapshot: snapshot, setupSnapshotCheckedAt: Date.now() }, thread };
      if (name === "threads:reserveWorktreeInternal") return { acquired: true };
      if (name === "threads:recordWorktreeMachineInternal") throw new Error("UNAUTHORIZED");
      return true;
    });
    const sdk = { run: vi.fn(async (command: string) => ({ stdout: command.includes("rev-parse") ? "abc123\n" : "", stderr: "", output: "", timedOut: false, exitCode: 0 })) };
    const layer = ThreadWorkspaces.layer.pipe(
      Layer.provide(fakeSandboxes({ sdk: sdk as never, overrides: { create: () => Effect.succeed(machineHandle), delete: remove } }).layer),
      Layer.provideMerge(actionContext(ctx)),
    );

    yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve(key)).pipe(Effect.provide(layer), Effect.flip);

    expect(remove).toHaveBeenCalledWith({ provider: "daytona", sandboxId: "thread-sandbox-1" });
    expect(mutationNames(ctx)).toContain("sandboxCosts:markPendingFinalizationInternal");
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
    const { layer } = setup(gitAnswers, {}, {
      project: {
        sandboxProvider: "e2b",
        sandboxSecrets: [{ envName: "API_KEY", secretId: "s1", secretName: "autopr-api-key-2", hosts: [], updatedAt: 1 }],
        setupSnapshot: { ...snapshot, provider: "e2b" },
        setupSnapshotCheckedAt: Date.now(),
      },
      sandboxes: { create: () => Effect.succeed(e2bHandle), connect: () => Effect.succeed({ sandbox: e2bHandle, sdk: { run: async () => ({ exitCode: 0, stdout: "abc123\n", stderr: "", output: "" }) } as never }) },
    });

    yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve(key)).pipe(Effect.provide(layer));

    expect(written).toEqual([["/home/autopr/.autopr/environment.json", JSON.stringify({ API_KEY: "autopr-api-key-2" })]]);
  }));
});

describe("freshCheckoutCommand", () => {
  const sh = (command: string, cwd: string) => {
    const result = spawnSync("bash", ["-c", command], { cwd, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  const repo = () => {
    const root = mkdtempSync(join(tmpdir(), "autopr-checkout-"));
    sh("git init -q -b main && git -c user.email=a@b -c user.name=a commit -q --allow-empty -m init", root);
    const marker = join(sh("git rev-parse --absolute-git-dir", root), "autopr-setup.done");
    writeFileSync(marker, "hash\n");
    return { root, marker };
  };

  it("drops the setup marker when the cleanup removes files setup created", () => {
    const { root, marker } = repo();
    writeFileSync(join(root, "generated.txt"), "from setup");
    sh(freshCheckoutCommand(root, "feature", "main"), root);
    expect(existsSync(join(root, "generated.txt"))).toBe(false);
    expect(existsSync(marker)).toBe(false);
    expect(sh("git branch --show-current", root)).toBe("feature");
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps the setup marker when the snapshot checkout is already clean", () => {
    const { root, marker } = repo();
    sh(freshCheckoutCommand(root, "feature", "main"), root);
    expect(existsSync(marker)).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });
});
