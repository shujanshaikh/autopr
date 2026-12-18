// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const action = vi.fn();
vi.mock("convex/react", () => ({ useConvex: () => ({ action }) }));

import { PierreDiffWorkerPoolProvider } from "./pierre-diff-view";
import { ToolOutput } from "./tool";

afterEach(() => {
  cleanup();
  action.mockReset();
  vi.useRealTimers();
});

const deferredContent = { threadId: "thread-1", messageId: "message-1", piece: "piece-1", toolCallId: "call-1" };
const liveDeferredContent = { threadId: "thread-1", messageId: "message-1", toolCallId: "call-live" };

const renderOutput = (output: unknown, options: { slug?: string; live?: boolean; client?: QueryClient } = {}) => {
  const client = options.client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <PierreDiffWorkerPoolProvider>
          <ToolOutput slug={options.slug ?? "bash"} output={output} errorText={undefined} live={options.live} />
        </PierreDiffWorkerPoolProvider>
      </QueryClientProvider>,
    ),
  };
};

describe("a tool output left out of the thread load", () => {
  it("loads its body when the card renders it", async () => {
    action.mockResolvedValue("all 412 tests passed");

    renderOutput({ content: "", details: {}, deferredContent });

    expect(screen.getByText("Loading output")).toBeTruthy();
    expect(await screen.findByText("all 412 tests passed")).toBeTruthy();
    expect(action).toHaveBeenCalledWith(expect.anything(), {
      threadId: "thread-1",
      messageId: "message-1",
      piece: "piece-1",
      toolCallId: "call-1",
    });
  });

  it("keeps loading while a live stream tool output waits for the progress save, then renders it", async () => {
    vi.useFakeTimers();
    action
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("live output persisted");

    renderOutput({ content: "", details: {}, deferredContent: liveDeferredContent }, { live: true });

    expect(screen.getByText("Loading output")).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Loading output")).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByText("live output persisted")).toBeTruthy();
    expect(action).toHaveBeenCalledTimes(3);
    expect(action).toHaveBeenCalledWith(expect.anything(), {
      threadId: "thread-1",
      messageId: "message-1",
      toolCallId: "call-live",
    });
  });

  it("refetches once when a live turn finishes after pending retries exhausted", async () => {
    vi.useFakeTimers();
    action.mockResolvedValue(null);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const output = { content: "", details: {}, deferredContent: liveDeferredContent };

    const { rerender } = renderOutput(output, { live: true, client });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50_000);
    });
    expect(screen.getByRole("alert").textContent).toContain("Output is still saving.");
    expect(action).toHaveBeenCalledTimes(13);

    action.mockResolvedValueOnce("saved at end of turn");
    rerender(
      <QueryClientProvider client={client}>
        <ToolOutput slug="bash" output={output} errorText={undefined} live={false} />
      </QueryClientProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(screen.getByText("saved at end of turn")).toBeTruthy();
  });

  it("renders a deferred edit tool's inline diff immediately without fetching output", () => {
    renderOutput(
      {
        content: "",
        details: {
          path: "src/a.ts",
          diff: {
            renderer: "pierre",
            fileName: "src/a.ts",
            status: "modified",
            patch: "",
            patchOmitted: true,
          },
        },
        deferredContent: liveDeferredContent,
      },
      { slug: "edit", live: true },
    );

    expect(screen.getByText("Diff omitted")).toBeTruthy();
    expect(action).not.toHaveBeenCalled();
  });
});
