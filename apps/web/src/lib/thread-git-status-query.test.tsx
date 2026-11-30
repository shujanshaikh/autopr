// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ fetchThreadDiff: vi.fn() }));
vi.mock("#/lib/thread-git-diff", () => ({ fetchThreadDiff: mocks.fetchThreadDiff }));

import { useThreadDiff } from "./thread-git-status-query";

const diff = (file: string) => ({
  files: [{ file, patch: `diff --git a/${file} b/${file}\n+x\n`, patchOmitted: false, status: "modified" as const }],
  commits: [],
  turns: [],
});

function render(initial: { changeKey: string; autoRefresh: boolean }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return renderHook(
    (props: { changeKey: string; autoRefresh: boolean }) => useThreadDiff({
      projectId: "p1",
      threadId: "t1",
      scope: { kind: "branch" },
      enabled: true,
      watching: true,
      ...props,
    }),
    { wrapper, initialProps: initial },
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("useThreadDiff", () => {
  it("reloads the diff after the agent changes something while auto-refresh is on", async () => {
    mocks.fetchThreadDiff.mockResolvedValueOnce(diff("before.ts")).mockResolvedValueOnce(diff("after.ts"));
    const { result, rerender } = render({ changeKey: "0:0", autoRefresh: true });
    await waitFor(() => expect(result.current.diff?.entries[0]?.file).toBe("before.ts"));

    rerender({ changeKey: "0:1", autoRefresh: true });

    await waitFor(() => expect(result.current.diff?.entries[0]?.file).toBe("after.ts"));
    expect(result.current.outdated).toBe(false);
    expect(mocks.fetchThreadDiff).toHaveBeenCalledTimes(2);
  });

  it("waits for a manual refresh and marks the diff outdated when auto-refresh is off", async () => {
    mocks.fetchThreadDiff.mockResolvedValueOnce(diff("before.ts")).mockResolvedValueOnce(diff("after.ts"));
    const { result, rerender } = render({ changeKey: "0:0", autoRefresh: false });
    await waitFor(() => expect(result.current.diff?.entries[0]?.file).toBe("before.ts"));

    rerender({ changeKey: "0:1", autoRefresh: false });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(result.current.outdated).toBe(true);
    expect(mocks.fetchThreadDiff).toHaveBeenCalledTimes(1);

    result.current.refresh();
    await waitFor(() => expect(result.current.diff?.entries[0]?.file).toBe("after.ts"));
    expect(result.current.outdated).toBe(false);
  });

  it("stops retrying a failed refresh until the next change", { timeout: 10_000 }, async () => {
    mocks.fetchThreadDiff.mockResolvedValueOnce(diff("before.ts")).mockRejectedValue(new Error("machine asleep"));
    const { result, rerender } = render({ changeKey: "0:0", autoRefresh: true });
    await waitFor(() => expect(result.current.diff).toBeDefined());

    rerender({ changeKey: "0:1", autoRefresh: true });
    await waitFor(() => expect(result.current.error?.message).toBe("machine asleep"), { timeout: 4_000 });
    const calls = mocks.fetchThreadDiff.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    expect(mocks.fetchThreadDiff).toHaveBeenCalledTimes(calls);
    expect(result.current.diff?.entries[0]?.file).toBe("before.ts");
  });

  it("retries a failed first load once the agent changes something", { timeout: 10_000 }, async () => {
    mocks.fetchThreadDiff.mockRejectedValueOnce(new Error("machine asleep")).mockRejectedValueOnce(new Error("machine asleep")).mockResolvedValueOnce(diff("after.ts"));
    const { result, rerender } = render({ changeKey: "0:0", autoRefresh: true });
    await waitFor(() => expect(result.current.error?.message).toBe("machine asleep"), { timeout: 4_000 });

    rerender({ changeKey: "0:1", autoRefresh: true });

    await waitFor(() => expect(result.current.diff?.entries[0]?.file).toBe("after.ts"));
    expect(result.current.error).toBeUndefined();
  });
});
