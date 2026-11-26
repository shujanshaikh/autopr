import { createThreadFeatureBranch } from "@autopr/backend/convex/lib/threadWorktree";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  requestGeneratedThreadTitle,
  shouldRequestThreadMetadata,
  ThreadTitleRequestError,
} from "./thread-title-generation";

describe("thread title generation", () => {
  it("retries only temporary title request failures", () => {
    expect(new ThreadTitleRequestError("Bad Request", 400).retryable).toBe(false);
    expect(new ThreadTitleRequestError("Too Many Requests", 429).retryable).toBe(true);
    expect(new ThreadTitleRequestError("Unavailable", 503).retryable).toBe(true);
  });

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

  it("requests a forced regeneration without trusting the current title", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(JSON.stringify({ title: "A better title", updated: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    await expect(
      requestGeneratedThreadTitle({
        projectId: "project/1",
        threadId: "thread/1",
        regenerate: true,
      }),
    ).resolves.toEqual({ title: "A better title", updated: true });

    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({ action: "regenerate_title" });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/project/project%2F1/thread/thread%2F1");
    fetchMock.mockRestore();
  });
});
