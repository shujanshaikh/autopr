// @vitest-environment jsdom

import { createThreadFeatureBranch, DEFAULT_THREAD_TITLE } from "@autopr/backend/convex/lib/threadWorktree";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { UIMessage } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const convex = vi.hoisted(() => ({ storedFirstMessage: undefined as string | undefined }));
vi.mock("convex/react", () => ({
  useQuery: (_query: unknown, args: unknown) => args === "skip" ? undefined : convex.storedFirstMessage,
}));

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
    type Props = { worktreeStatus: "pending" | "provisioning" | "ready"; startUnloaded?: boolean };
    const { rerender } = renderHook(({ worktreeStatus, startUnloaded = false }: Props) => useThreadTitleGeneration({
      projectId: "project-1",
      threadId: "thread-1",
      title: DEFAULT_THREAD_TITLE,
      featureBranch: createThreadFeatureBranch(DEFAULT_THREAD_TITLE, "thread-1"),
      worktreeStatus,
      messages,
      startUnloaded,
    }), { initialProps: { worktreeStatus: "pending" } as Props });

    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(signals).toHaveLength(1);

    for (const worktreeStatus of ["provisioning", "ready"] as const) {
      for (const startUnloaded of [true, false]) {
        rerender({ worktreeStatus, startUnloaded });
        await act(() => vi.advanceTimersByTimeAsync(2_000));
      }
    }
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
  });

  it("names a long thread from its stored first message, not from the oldest one loaded", async () => {
    const fetched = vi.fn((_url: string, _init: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetched);
    convex.storedFirstMessage = undefined;
    const { rerender } = renderHook(() => useThreadTitleGeneration({
      projectId: "project-1",
      threadId: "thread-2",
      title: DEFAULT_THREAD_TITLE,
      messages,
      startUnloaded: true,
    }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(fetched).not.toHaveBeenCalled();

    convex.storedFirstMessage = "Set up the project";
    rerender();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(fetched).toHaveBeenCalledOnce();
    expect(fetched.mock.calls[0]![1].body).toContain("Set up the project");
  });
});
