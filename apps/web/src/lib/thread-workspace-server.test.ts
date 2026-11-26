import { describe, expect, it } from "vite-plus/test";
import { createThreadFeatureBranch } from "@autopr/backend/convex/lib/threadWorktree";

import {
  persistedTemporaryThreadWorkspace,
  persistedThreadWorkspace,
} from "./thread-workspace-server";

describe("persistedThreadWorkspace", () => {
  it("requires live branch inspection for checkout-mode workspaces", () => {
    expect(persistedThreadWorkspace({ workspaceMode: "checkout" })).toBeNull();
  });

  it("reuses a ready worktree", () => {
    expect(persistedThreadWorkspace({
      workspaceMode: "worktree",
      worktreeStatus: "ready",
      baseBranch: "main",
      featureBranch: "autopr/fix-rate-limit",
      worktreePath: "/home/.autopr/worktrees/widget/fix-rate-limit",
      headSha: "abc123",
    })).toMatchObject({
      workspaceMode: "worktree",
      featureBranch: "autopr/fix-rate-limit",
      worktreePath: "/home/.autopr/worktrees/widget/fix-rate-limit",
    });
  });

  it("requires explicit provisioning for a pending worktree", () => {
    expect(persistedThreadWorkspace({
      workspaceMode: "worktree",
      worktreeStatus: "pending",
      baseBranch: "main",
      featureBranch: "autopr/new-thread",
      worktreePath: "/home/.autopr/worktrees/widget/new-thread",
    })).toBeNull();
  });
});

describe("persistedTemporaryThreadWorkspace", () => {
  const threadId = "thread-1";
  const featureBranch = createThreadFeatureBranch("New thread", threadId);
  const worktree = {
    workspaceMode: "worktree" as const,
    baseBranch: "main",
    featureBranch,
    worktreePath: "/home/.autopr/worktrees/widget/thread-1",
    headSha: "abc123",
  };

  it("never lets metadata generation provision or join a pending worktree", () => {
    expect(persistedTemporaryThreadWorkspace({
      ...worktree,
      worktreeStatus: "pending",
    }, threadId)).toBeNull();
    expect(persistedTemporaryThreadWorkspace({
      ...worktree,
      worktreeStatus: "provisioning",
    }, threadId)).toBeNull();
  });

  it("returns only a ready provisional worktree", () => {
    expect(persistedTemporaryThreadWorkspace({
      ...worktree,
      worktreeStatus: "ready",
    }, threadId)).toMatchObject({ featureBranch });
    expect(persistedTemporaryThreadWorkspace({
      ...worktree,
      featureBranch: "autopr/fix-worktree-startup",
      worktreeStatus: "ready",
    }, threadId)).toBeNull();
  });
});
