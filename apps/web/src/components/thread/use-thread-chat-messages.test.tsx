// @vitest-environment jsdom

import { createThreadFeatureBranch, DEFAULT_THREAD_TITLE } from "@autopr/backend/convex/lib/threadWorktree";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { UIMessage } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useThreadTitleGeneration } from "./use-thread-chat-messages";

const messages: UIMessage[] = [{ id: "u1", role: "user", parts: [{ type: "text", text: "Make the dashboard load faster" }] }];

describe("useThreadTitleGeneration", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("asks for names at once, and only once while the machine moves through its setup states", async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => {
      signals.push(init.signal!);
      return new Promise<Response>(() => {});
    }));
    type Props = { worktreeStatus: "pending" | "provisioning" | "ready" };
    const { rerender } = renderHook(({ worktreeStatus }: Props) => useThreadTitleGeneration({
      projectId: "project-1",
      threadId: "thread-1",
      title: DEFAULT_THREAD_TITLE,
      featureBranch: createThreadFeatureBranch(DEFAULT_THREAD_TITLE, "thread-1"),
      worktreeStatus,
      messages,
    }), { initialProps: { worktreeStatus: "pending" } as Props });

    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(signals).toHaveLength(1);

    for (const worktreeStatus of ["provisioning", "ready"] as const) {
      rerender({ worktreeStatus });
      await act(() => vi.advanceTimersByTimeAsync(2_000));
    }
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
  });
});
