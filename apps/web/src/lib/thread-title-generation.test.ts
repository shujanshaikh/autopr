import { createThreadFeatureBranch } from "@autopr/backend/convex/lib/threadWorktree";
import { describe, expect, it } from "vite-plus/test";

import { shouldRequestThreadMetadata } from "./thread-title-generation";

describe("thread title generation", () => {
  it("generates the title immediately but waits for a ready worktree before renaming its branch", () => {
    const threadId = "thread-1";
    const featureBranch = createThreadFeatureBranch("New thread", threadId);

    expect(
      shouldRequestThreadMetadata({
        title: "New thread",
        featureBranch,
        threadId,
        worktreeStatus: "pending",
      }),
    ).toBe(true);
    expect(
      shouldRequestThreadMetadata({
        title: "Fix worktree startup",
        featureBranch,
        threadId,
        worktreeStatus: "provisioning",
      }),
    ).toBe(false);
    expect(
      shouldRequestThreadMetadata({
        title: "Fix worktree startup",
        featureBranch,
        threadId,
        worktreeStatus: "ready",
      }),
    ).toBe(true);
    expect(
      shouldRequestThreadMetadata({
        title: "Fix worktree startup",
        featureBranch: "autopr/fix-worktree-startup",
        threadId,
        worktreeStatus: "ready",
      }),
    ).toBe(false);
  });
});
