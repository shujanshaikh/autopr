// @vitest-environment jsdom

import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { type FunctionReference, getFunctionName } from "convex/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

type Rows = Array<{ role: string; [key: string]: unknown }>;

const mocks = vi.hoisted(() => ({
  rows: undefined as Rows | undefined,
  turns: new WeakMap<Rows, { earlier: Rows; latest: Rows }>(),
  hydrate: vi.fn(async () => [] as unknown[]),
}));

vi.mock("convex/react", () => ({
  useQuery: (query: FunctionReference<"query">) => {
    const rows = mocks.rows;
    if (rows === undefined) return undefined;
    let turns = mocks.turns.get(rows);
    if (!turns) {
      const turnStart = rows.findLastIndex((row) => row.role === "user");
      turns = { earlier: rows.slice(0, turnStart), latest: rows.slice(turnStart) };
      mocks.turns.set(rows, turns);
    }
    return getFunctionName(query) === "messages:listLatestTurn" ? turns.latest : turns.earlier;
  },
  useAction: () => mocks.hydrate,
}));

const { useThreadMessages } = await import("./thread-messages-query");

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

  it("shows earlier turns before the latest turn", () => {
    mocks.rows = [
      { messageId: "u2", role: "user", parts: [{ type: "text", text: "first" }], updatedAt: 1 },
      { messageId: "a2", role: "assistant", parts: [{ type: "text", text: "done" }], updatedAt: 2 },
      { messageId: "u3", role: "user", parts: [{ type: "text", text: "second" }], updatedAt: 3 },
      { messageId: "a3", role: "assistant", parts: [{ type: "text", text: "working" }], updatedAt: 4 },
    ];
    const { result } = renderHook(() => useThreadMessages("t2", true, false));
    expect(result.current.initialMessages?.map((message) => message.id)).toEqual(["u2", "a2", "u3", "a3"]);
    expect(result.current.lastReplyPersisted).toBe(true);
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
