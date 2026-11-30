// @vitest-environment jsdom

import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  rows: undefined as unknown,
  hydrate: vi.fn(async () => [] as unknown[]),
  convex: undefined as unknown,
}));

vi.mock("convex/react", () => ({
  useQuery: () => mocks.rows,
  useAction: () => mocks.hydrate,
  useConvex: () => mocks.convex,
}));

const { prefetchThread, useThreadMessages, useWarmRecentThreads } = await import("./thread-messages-query");

const blob = { partsR2Key: "r2/a", partsBlobSizeBytes: 10, partsBlobSha256: "abc" };
const rows = [
  { messageId: "u1", role: "user", parts: [{ type: "text", text: "hi" }], updatedAt: 1 },
  { messageId: "a1", role: "assistant", parts: [], ...blob, updatedAt: 2 },
];
const assistantParts = [{ type: "text", text: "hello from storage" }];

afterEach(() => {
  cleanup();
  mocks.hydrate.mockClear();
});

describe("useThreadMessages", () => {
  it("shows a revisited thread's messages before its query returns", async () => {
    mocks.rows = rows;
    mocks.hydrate.mockResolvedValueOnce([{ messageId: "a1", ...blob, parts: assistantParts }]);
    const first = renderHook(() => useThreadMessages("t1", true, true));
    await waitFor(() => expect(first.result.current.initialMessages?.[1]?.parts).toEqual(assistantParts));
    first.unmount();

    mocks.rows = undefined;
    const revisit = renderHook(() => useThreadMessages("t1", true, true));
    expect(revisit.result.current.initialMessages?.map((message) => message.id)).toEqual(["u1", "a1"]);
    expect(revisit.result.current.initialMessages?.[1]?.parts).toEqual(assistantParts);

    const running = renderHook(() => useThreadMessages("t1", true, false));
    expect(running.result.current.initialMessages).toBeUndefined();
    running.unmount();

    mocks.rows = rows;
    revisit.rerender();
    expect(revisit.result.current.initialMessages?.[1]?.parts).toEqual(assistantParts);
    expect(mocks.hydrate).toHaveBeenCalledOnce();
  });

  it("does not cache a thread with no messages", async () => {
    mocks.rows = [];
    const empty = renderHook(() => useThreadMessages("t-empty", true, true));
    await waitFor(() => expect(empty.result.current.initialMessages).toEqual([]));
    empty.unmount();

    mocks.rows = undefined;
    const revisit = renderHook(() => useThreadMessages("t-empty", true, true));
    expect(revisit.result.current.initialMessages).toBeUndefined();
  });

  it("does not show another thread's cached messages", () => {
    mocks.rows = undefined;
    const other = renderHook(() => useThreadMessages("t2", true, true));
    expect(other.result.current.initialMessages).toBeUndefined();
  });

  it("reuses a hover prefetch instead of fetching the stored parts again", async () => {
    const threeRows = rows.map((row) => row.role === "assistant"
      ? { ...row, messageId: "a3", partsR2Key: "r2/c", partsBlobSha256: "c" }
      : { ...row, messageId: "u3" });
    const blobC = { messageId: "a3", partsR2Key: "r2/c", partsBlobSizeBytes: 10, partsBlobSha256: "c" };
    const convex = {
      prewarmQuery: vi.fn(),
      query: vi.fn(async () => threeRows),
      action: vi.fn(async () => [{ ...blobC, parts: assistantParts }]),
    };
    prefetchThread(convex as never, "t3");

    mocks.rows = threeRows;
    const view = renderHook(() => useThreadMessages("t3", true, true));
    await waitFor(() => expect(view.result.current.initialMessages?.[1]?.parts).toEqual(assistantParts));
    expect(convex.action).toHaveBeenCalledOnce();
    expect(mocks.hydrate).not.toHaveBeenCalled();
  });

  it("keeps a hovered thread ready to open", async () => {
    const hovered = rows.map((row) => row.role === "assistant"
      ? { ...row, messageId: "a4", partsR2Key: "r2/d", partsBlobSha256: "d" }
      : { ...row, messageId: "u4" });
    const blobD = { messageId: "a4", partsR2Key: "r2/d", partsBlobSizeBytes: 10, partsBlobSha256: "d" };
    const convex = {
      prewarmQuery: vi.fn(),
      query: vi.fn(async () => hovered),
      action: vi.fn(async () => [{ ...blobD, parts: assistantParts }]),
    };
    prefetchThread(convex as never, "t4");
    await waitFor(() => expect(convex.action).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));

    mocks.rows = undefined;
    const view = renderHook(() => useThreadMessages("t4", true, true));
    expect(view.result.current.initialMessages?.map((message) => message.id)).toEqual(["u4", "a4"]);
    expect(view.result.current.initialMessages?.[1]?.parts).toEqual(assistantParts);
  });

  it("reports whether the newest saved message is a finished reply", () => {
    mocks.rows = undefined;
    const view = renderHook(() => useThreadMessages("t5", true, true));
    expect(view.result.current.lastReplyPersisted).toBeUndefined();

    mocks.rows = [...rows, { messageId: "u2", role: "user", parts: [{ type: "text", text: "more" }], updatedAt: 3 }, { messageId: "a2", role: "assistant", parts: [], updatedAt: 4 }];
    view.rerender();
    expect(view.result.current.lastReplyPersisted).toBe(false);

    mocks.rows = rows;
    view.rerender();
    expect(view.result.current.lastReplyPersisted).toBe(true);
  });

  it("does not start a second prefetch while one is still running", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const convex = { prewarmQuery: vi.fn(), query: vi.fn(() => new Promise(() => undefined)), action: vi.fn() };
    prefetchThread(convex as never, "t6");
    now.mockReturnValue(1_000_000 + 60_000);
    prefetchThread(convex as never, "t6");
    expect(convex.query).toHaveBeenCalledOnce();
    now.mockRestore();
  });

  it("retries a stored reply that failed to load instead of caching the failure", async () => {
    const failedRows = rows.map((row) => row.role === "assistant"
      ? { ...row, messageId: "a7", partsR2Key: "r2/g", partsBlobSha256: "g" }
      : { ...row, messageId: "u7" });
    const blobG = { messageId: "a7", partsR2Key: "r2/g", partsBlobSizeBytes: 10, partsBlobSha256: "g" };
    const unavailable = [{ type: "text", text: "Assistant response content is unavailable" }];
    mocks.rows = failedRows;
    mocks.hydrate.mockResolvedValueOnce([{ ...blobG, parts: unavailable, unavailable: true }]);
    const first = renderHook(() => useThreadMessages("t7", true, true));
    await waitFor(() => expect(first.result.current.initialMessages?.[1]?.parts).toEqual(unavailable));
    first.unmount();

    mocks.rows = undefined;
    expect(renderHook(() => useThreadMessages("t7", true, true)).result.current.initialMessages).toBeUndefined();

    mocks.rows = failedRows;
    mocks.hydrate.mockResolvedValueOnce([{ ...blobG, parts: assistantParts }]);
    const retry = renderHook(() => useThreadMessages("t7", true, true));
    await waitFor(() => expect(retry.result.current.initialMessages?.[1]?.parts).toEqual(assistantParts));
    expect(mocks.hydrate).toHaveBeenCalledTimes(2);
  });

  it("does not cache a thread with uploaded files whose links expire", async () => {
    mocks.rows = [{
      messageId: "u8",
      role: "user",
      parts: [{ type: "file", filename: "shot.png", mediaType: "image/png", url: "https://r2.test/signed", providerMetadata: { autopr: { r2Key: "uploads/shot.png" } } }],
      updatedAt: 1,
    }];
    const first = renderHook(() => useThreadMessages("t8", true, true));
    await waitFor(() => expect(first.result.current.initialMessages).toHaveLength(1));
    first.unmount();

    mocks.rows = undefined;
    expect(renderHook(() => useThreadMessages("t8", true, true)).result.current.initialMessages).toBeUndefined();
  });
});

describe("useWarmRecentThreads", () => {
  it("prefetches the five most recently updated threads once", async () => {
    const convex = { prewarmQuery: vi.fn(), query: vi.fn(async () => []), action: vi.fn(async () => []) };
    mocks.convex = convex;
    const threads = Array.from({ length: 7 }, (_, index) => ({ threadId: `warm-${index}`, updatedAt: index }));
    const warm = renderHook(({ list }) => useWarmRecentThreads(list), { initialProps: { list: threads } });
    await waitFor(() => expect(convex.query).toHaveBeenCalledTimes(5));
    expect(convex.query.mock.calls.map((call) => (call as unknown[])[1])).toEqual(
      ["warm-6", "warm-5", "warm-4", "warm-3", "warm-2"].map((threadId) => ({ threadId })),
    );

    warm.rerender({ list: [...threads, { threadId: "warm-new", updatedAt: 99 }] });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(convex.query).toHaveBeenCalledTimes(5);
  });
});
