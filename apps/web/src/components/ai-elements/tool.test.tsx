// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const action = vi.fn();
vi.mock("convex/react", () => ({ useConvex: () => ({ action }) }));

import { ToolOutput } from "./tool";

afterEach(() => {
  cleanup();
  action.mockReset();
});

const deferredContent = { threadId: "thread-1", messageId: "message-1", piece: "piece-1", toolCallId: "call-1", chars: 4_000 };

const renderOutput = (output: unknown) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <ToolOutput slug="run" output={output} errorText={undefined} />
  </QueryClientProvider>,
);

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

  it("offers a retry when the body is gone", async () => {
    action.mockResolvedValue(null);

    renderOutput({ content: "", details: {}, deferredContent });

    expect(await screen.findByRole("alert", {}, { timeout: 4_000 })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});
