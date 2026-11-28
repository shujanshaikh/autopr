import { describe, expect, it } from "vite-plus/test";

import {
  threadScopedBranch,
  assessWorktreeCleanup,
  createSemanticFeatureBranch,
  createThreadFeatureBranch,
  isTemporaryThreadFeatureBranch,
  parseGitRemoteHeadNames,
  resolveAvailableThreadFeatureBranch,
  resolveThreadBaseBranch,
  resolveThreadWorkspaceMode,
} from "./threadWorktree";

describe("thread worktree metadata", () => {
  it("generates safe, deterministic, unique feature branch names", () => {
    const branch = createThreadFeatureBranch("Fix: spaces, ünicode & refs.lock", "thread/ABC-123");

    expect(branch).toBe("autopr/fix-spaces-unicode-refs-lock-abc-123");
    expect(branch).toMatch(/^autopr\/[a-z0-9][a-z0-9-]*$/);
    expect(branch.length).toBeLessThanOrEqual(120);
    expect(createThreadFeatureBranch("Fix: spaces, ünicode & refs.lock", "thread/ABC-123")).toBe(branch);
    expect(createThreadFeatureBranch("Fix: spaces, ünicode & refs.lock", "thread/ABC-124")).not.toBe(branch);
  });

  it("adds a stable numeric suffix when a generated feature branch already exists", () => {
    const preferred = "autopr/improve-git-controls-abc-123";

    expect(resolveAvailableThreadFeatureBranch(preferred, ["main"])).toBe(preferred);
    expect(resolveAvailableThreadFeatureBranch(preferred, [preferred])).toBe(`${preferred}-2`);
    expect(resolveAvailableThreadFeatureBranch(preferred, [
      preferred.toUpperCase(),
      `${preferred}-2`,
      `${preferred}-3`,
    ])).toBe(`${preferred}-4`);
  });

  it("normalizes generated semantic branches without UUID suffixes or nested prefixes", () => {
    expect(createSemanticFeatureBranch("feature/Improve PR descriptions!"))
      .toBe("autopr/improve-pr-descriptions");
    expect(createSemanticFeatureBranch("refs/heads/autopr/Fix invalid Git refs"))
      .toBe("autopr/fix-invalid-git-refs");
    expect(createSemanticFeatureBranch("***"))
      .toBe("autopr/project-changes");
  });

  it("recognizes only the provisional branch allocated for a new thread", () => {
    const threadId = "8a581f31-e2bb-4c22-ae16-46915612d513";

    expect(isTemporaryThreadFeatureBranch(
      createThreadFeatureBranch("New thread", threadId),
      threadId,
    )).toBe(true);
    expect(isTemporaryThreadFeatureBranch("autopr/fix-git-actions", threadId)).toBe(false);
    expect(isTemporaryThreadFeatureBranch(undefined, threadId)).toBe(false);
  });

  it("keeps collision-resolved branch names within the Git workflow limit", () => {
    const preferred = `autopr/${"x".repeat(113)}`;
    const resolved = resolveAvailableThreadFeatureBranch(preferred, [preferred]);

    expect(resolved).toBe(`${preferred.slice(0, 118)}-2`);
    expect(resolved.length).toBeLessThanOrEqual(120);
  });

  it("parses remote head names for collision checks", () => {
    expect(parseGitRemoteHeadNames([
      `${"a".repeat(40)}\trefs/heads/autopr/improve-git-controls-abc-123`,
      `${"b".repeat(40)}\trefs/heads/autopr/improve-git-controls-abc-123-2`,
      "malformed diagnostic",
      "",
    ].join("\n"))).toEqual([
      "autopr/improve-git-controls-abc-123",
      "autopr/improve-git-controls-abc-123-2",
    ]);
  });

  it("provides safe lazy-migration fallbacks for existing thread metadata", () => {
    expect(resolveThreadBaseBranch({}, {
      currentBranch: "release",
      repoBranch: "main",
      defaultBranch: "trunk",
    })).toBe("release");
    expect(resolveThreadBaseBranch({ baseBranch: "main" }, {
      currentBranch: "release",
      repoBranch: "release",
    })).toBe("main");
  });

  it("defaults new and metadata-less legacy threads to the shared checkout", () => {
    expect(resolveThreadWorkspaceMode({ workspaceMode: "checkout" })).toBe("checkout");
    expect(resolveThreadWorkspaceMode({})).toBe("checkout");
  });

  it("provisions worktrees only for explicit or legacy worktree-backed threads", () => {
    expect(resolveThreadWorkspaceMode({ workspaceMode: "worktree" })).toBe("worktree");
    expect(resolveThreadWorkspaceMode({ featureBranch: "autopr/legacy-thread" })).toBe("worktree");
    expect(resolveThreadWorkspaceMode({ worktreePath: "/home/.autopr/worktrees/autopr/legacy" })).toBe("worktree");
    expect(resolveThreadWorkspaceMode({
      workspaceMode: "checkout",
      featureBranch: "stale-branch-metadata",
    })).toBe("checkout");
  });
});

describe("thread worktree cleanup safeguards", () => {
  it("removes only clean worktrees and always preserves the branch", () => {
    expect(assessWorktreeCleanup("\n")).toEqual({
      canRemoveWorktree: true,
      preserveBranch: true,
      reason: undefined,
    });
    expect(assessWorktreeCleanup(" M apps/web/src/app.tsx\n")).toMatchObject({
      canRemoveWorktree: false,
      preserveBranch: true,
    });
  });

  it("keeps generated branch names unique per thread when threads no longer share a repository", () => {
    expect(threadScopedBranch("autopr/fix-login", "thread-abc123")).toBe("autopr/fix-login-abc123");
    expect(threadScopedBranch("autopr/fix-login-abc123", "thread-abc123")).toBe("autopr/fix-login-abc123");
    expect(threadScopedBranch(`autopr/${"x".repeat(200)}`, "thread-abc123")).toHaveLength(120);
  });
});
