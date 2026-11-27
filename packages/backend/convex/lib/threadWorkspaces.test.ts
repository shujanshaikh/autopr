import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { vi } from "vite-plus/test";

import { actionContext, fakeActionCtx, fakeSandboxes, mutationNames } from "./effect.test-helper";
import { ThreadWorkspaces } from "./threadWorkspaces";
import { createThreadWorktreePath } from "./threadWorktree";

const project = {
  projectId: "project-1",
  sandboxStatus: "ready",
  sandboxId: "sandbox-1",
  sandboxProvider: "daytona",
  repoName: "repo",
  defaultBranch: "main",
};
const thread = { threadId: "thread-1", title: "Fix bug", workspaceMode: "worktree", baseBranch: "main" };
const key = { authorId: "author-1", projectId: "project-1", threadId: "thread-1" };

/** A sandbox whose git answers each command through `run`. */
function setup(run: (command: string) => { exitCode: number; stdout?: string; stderr?: string }, worktree: object = {}) {
  const ctx = fakeActionCtx((name) => {
    if (name === "threads:getWorktreeContextInternal") return { project, thread: { ...thread, ...worktree } };
    if (name === "threads:reserveWorktreeInternal") return { acquired: true };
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
    Layer.provide(fakeSandboxes({ sdk: sdk as never }).layer),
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
    expect(mutationNames(ctx)).toEqual(["threads:reserveWorktreeInternal", "threads:markWorktreeReadyInternal"]);
  }));

  it.effect("marks a failed provisioning attempt and reports Git's output", () => Effect.gen(function* () {
    const { ctx, layer } = setup((command) => command.includes("worktree prune")
      ? { exitCode: 128, stderr: "fatal: not a git repository" }
      : { exitCode: 0 });

    const error = yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve(key)).pipe(Effect.provide(layer), Effect.flip);

    expect(error).toMatchObject({ code: "THREAD_WORKTREE_PROVISION_FAILED", message: "fatal: not a git repository" });
    expect(mutationNames(ctx)).toEqual(["threads:reserveWorktreeInternal", "threads:markWorktreeFailedInternal"]);
    expect(ctx.runMutation.mock.calls[1]![1]).toMatchObject({ error: "fatal: not a git repository" });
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
});
