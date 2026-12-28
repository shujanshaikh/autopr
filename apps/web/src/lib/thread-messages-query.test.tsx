// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { type FunctionReference, getFunctionName } from "convex/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  rows: undefined as unknown,
  earlier: { results: [] as unknown[], status: "Exhausted", loadMore: vi.fn() },
  hydrate: vi.fn(async (_args: unknown) => [] as unknown[]),
  turns: new Map<string, unknown[]>(),
  earlierByThread: new Map<string, unknown[]>(),
  watchers: new Map<string, () => void>(),
  prewarmQuery: vi.fn(),
  query: vi.fn(),
}));

const convex = vi.hoisted(() => ({
  watchQuery: (query: FunctionReference<"query">, { threadId }: { threadId: string }) => ({
    localQueryResult: () => mocks.turns.get(threadId),
    onUpdate: (listener: () => void) => {
      const key = `${getFunctionName(query)} ${threadId}`;
      mocks.watchers.set(key, listener);
      return () => mocks.watchers.delete(key);
    },
  }),
  prewarmQuery: (options: { query: FunctionReference<"query">; args: { threadId: string } }) => {
    mocks.prewarmQuery(getFunctionName(options.query), options.args);
  },
  query: async (query: FunctionReference<"query">, args: { threadId: string }) => {
    const name = getFunctionName(query);
    mocks.query(name, args);
    return name === "messages:listLatestTurn"
      ? mocks.turns.get(args.threadId) ?? []
      : { page: mocks.earlierByThread.get(args.threadId) ?? [] };
  },
  action: (_action: unknown, args: unknown) => mocks.hydrate(args),
}));

vi.mock("convex/react", () => ({
  useQuery: (query: FunctionReference<"query">) => getFunctionName(query) === "messages:listLatestTurn" ? mocks.rows : undefined,
  usePaginatedQuery: () => mocks.earlier,
  useAction: () => mocks.hydrate,
  useConvex: () => convex,
}));

const { joinMessageWindows, prefetchThread, useKeepThreadsWarm, useStreamingReply, useThreadMessages } = await import("./thread-messages-query");
const cached = { showCached: true };
const uncached = { showCached: false };

const rows = [
  { messageId: "u1", role: "user", parts: [{ type: "text", text: "hi" }], updatedAt: 1 },
  { messageId: "a1", role: "assistant", parts: [], partsPieces: ["abc"], updatedAt: 2 },
];
const assistantParts = [{ type: "text", text: "hello from storage" }];

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  mocks.hydrate.mockClear();
  mocks.hydrate.mockImplementation(async () => []);
  mocks.query.mockClear();
  mocks.prewarmQuery.mockClear();
  mocks.turns.clear();
  mocks.earlierByThread.clear();
  mocks.watchers.clear();
  mocks.earlier = { results: [], status: "Exhausted", loadMore: vi.fn() };
});

describe("useThreadMessages", () => {
  it("shows a revisited thread's messages before its query returns", async () => {
    mocks.rows = rows;
    mocks.hydrate.mockResolvedValueOnce([{ messageId: "a1", piece: "abc", parts: assistantParts }]);
    const first = renderHook(() => useThreadMessages("t1", true, cached));
    await waitFor(() => expect(first.result.current.initialMessages?.[1]?.parts).toEqual(assistantParts));
    first.unmount();

    mocks.rows = undefined;
    const revisit = renderHook(() => useThreadMessages("t1", true, cached));
    expect(revisit.result.current.initialMessages?.map((message) => message.id)).toEqual(["u1", "a1"]);
    expect(revisit.result.current.initialMessages?.[1]?.parts).toEqual(assistantParts);

    const running = renderHook(() => useThreadMessages("t1", true, uncached));
    expect(running.result.current.initialMessages).toBeUndefined();
    running.unmount();

    mocks.rows = rows;
    revisit.rerender();
    expect(revisit.result.current.initialMessages?.[1]?.parts).toEqual(assistantParts);
    expect(mocks.hydrate).toHaveBeenCalledOnce();
  });

  it("retries a stored reply that failed to load instead of caching the failure", async () => {
    const failedRows = rows.map((row) => row.role === "assistant"
      ? { ...row, messageId: "a7", partsPieces: ["g"] }
      : { ...row, messageId: "u7" });
    const pieceG = { messageId: "a7", piece: "g" };
    const unavailable = [{ type: "text", text: "Assistant response content is unavailable" }];
    mocks.rows = failedRows;
    mocks.hydrate.mockResolvedValueOnce([{ ...pieceG, parts: unavailable, unavailable: true }]);
    const first = renderHook(() => useThreadMessages("t7", true, cached));
    await waitFor(() => expect(first.result.current.initialMessages?.[1]?.parts).toEqual(unavailable));
    first.unmount();

    mocks.rows = undefined;
    expect(renderHook(() => useThreadMessages("t7", true, cached)).result.current.initialMessages).toBeUndefined();

    mocks.rows = failedRows;
    mocks.hydrate.mockResolvedValueOnce([{ ...pieceG, parts: assistantParts }]);
    const retry = renderHook(() => useThreadMessages("t7", true, cached));
    await waitFor(() => expect(retry.result.current.initialMessages?.[1]?.parts).toEqual(assistantParts));
    expect(mocks.hydrate).toHaveBeenCalledTimes(2);
  });

  it("loads only the new piece when a running reply saves again, and keeps its inline tail", async () => {
    const reply = (pieces: string[], tail: string) =>
      [rows[0], { ...rows[1], messageId: "a9", partsPieces: pieces, parts: [{ type: "text", text: tail }] }];
    mocks.rows = reply(["p1"], "tail 1");
    mocks.hydrate.mockResolvedValueOnce([{ messageId: "a9", piece: "p1", parts: [{ type: "text", text: "one" }] }]);
    const view = renderHook(() => useThreadMessages("t9", true, cached));
    await waitFor(() => expect(view.result.current.initialMessages?.[1]?.parts).toEqual([
      { type: "text", text: "one" },
      { type: "text", text: "tail 1" },
    ]));

    mocks.rows = reply(["p1", "p2"], "tail 2");
    mocks.hydrate.mockResolvedValueOnce([{ messageId: "a9", piece: "p2", parts: [{ type: "text", text: "two" }] }]);
    view.rerender();
    await waitFor(() => expect(view.result.current.initialMessages?.[1]?.parts).toEqual([
      { type: "text", text: "one" },
      { type: "text", text: "two" },
      { type: "text", text: "tail 2" },
    ]));
    expect(mocks.hydrate.mock.calls.map((call) => (call as unknown[])[0])).toEqual([
      { threadId: "t9", pieces: [{ messageId: "a9", piece: "p1" }], deferToolContent: true },
      { threadId: "t9", pieces: [{ messageId: "a9", piece: "p2" }], deferToolContent: true },
    ]);
  });

  it("does not cache a thread with uploaded files whose links expire", async () => {
    mocks.rows = [{
      messageId: "u8",
      role: "user",
      parts: [{ type: "file", filename: "shot.png", mediaType: "image/png", url: "https://r2.test/signed", providerMetadata: { autopr: { r2Key: "uploads/shot.png" } } }],
      updatedAt: 1,
    }];
    const first = renderHook(() => useThreadMessages("t8", true, cached));
    await waitFor(() => expect(first.result.current.initialMessages).toHaveLength(1));
    first.unmount();

    mocks.rows = undefined;
    expect(renderHook(() => useThreadMessages("t8", true, cached)).result.current.initialMessages).toBeUndefined();
  });

  it("leaves the reply its live stream is delivering to the stream, and loads it once the stream ends", async () => {
    const tail = { type: "text", text: "unassembled tail" };
    const streamedRows = rows.map((row) => ({ ...row, messageId: `${row.messageId}-9`, ...(row.role === "assistant" ? { parts: [tail], partsPieces: ["s"] } : {}) }));
    const pieceS = { messageId: "a1-9", piece: "s" };
    mocks.rows = streamedRows;
    const stream = renderHook(({ messageId }: { messageId?: string }) => useStreamingReply("t9", messageId, undefined), {
      initialProps: { messageId: "a1-9" } as { messageId?: string },
    });
    const view = renderHook(() => useThreadMessages("t9", true, uncached));

    await waitFor(() => expect(view.result.current.initialMessages?.map((message) => message.id)).toEqual(["u1-9", "a1-9"]));
    expect(view.result.current.initialMessages?.[1]?.parts).toEqual([]);
    expect(mocks.hydrate).not.toHaveBeenCalled();

    mocks.hydrate.mockResolvedValueOnce([{ ...pieceS, parts: assistantParts }]);
    stream.rerender({ messageId: undefined });
    await waitFor(() => expect(view.result.current.initialMessages?.[1]?.parts).toEqual([...assistantParts, tail]));
    expect(mocks.hydrate).toHaveBeenCalledOnce();
  });

  it("loads the running reply from storage once its live stream stops delivering", async () => {
    const stalledRows = rows.map((row) => ({ ...row, messageId: `${row.messageId}-10`, ...(row.role === "assistant" ? { partsPieces: ["t"] } : {}) }));
    const pieceT = { messageId: "a1-10", piece: "t" };
    mocks.rows = stalledRows;
    vi.useFakeTimers();
    renderHook(() => useStreamingReply("t10", "a1-10", "last chunk"));
    const view = renderHook(() => useThreadMessages("t10", true, uncached));
    expect(mocks.hydrate).not.toHaveBeenCalled();

    mocks.hydrate.mockResolvedValueOnce([{ ...pieceT, parts: assistantParts }]);
    act(() => {
      vi.advanceTimersByTime(6_000);
    });
    vi.useRealTimers();
    await waitFor(() => expect(view.result.current.initialMessages?.[1]?.parts).toEqual(assistantParts));
  });

  const textRow = (messageId: string, role: "user" | "assistant" = "user") =>
    ({ messageId, role, parts: [{ type: "text", text: messageId }], updatedAt: 1 });
  const shownIds = (view: { result: { current: ReturnType<typeof useThreadMessages> } }) =>
    view.result.current.initialMessages?.map((message) => message.id);

  it("shows the latest turn while earlier turns are still loading, then fills them in above", async () => {
    mocks.rows = [textRow("u20"), textRow("a20", "assistant")];
    mocks.earlier = { results: [], status: "LoadingFirstPage", loadMore: vi.fn() };
    const view = renderHook(() => useThreadMessages("t20", true, uncached));
    expect(shownIds(view)).toEqual(["u20", "a20"]);
    expect(view.result.current.earlier.more).toBe(true);

    const piece = Promise.withResolvers<unknown[]>();
    mocks.hydrate.mockReturnValueOnce(piece.promise);
    mocks.earlier = {
      results: [{ ...textRow("a19", "assistant"), parts: [], partsPieces: ["p"] }, textRow("u19")],
      status: "Exhausted",
      loadMore: vi.fn(),
    };
    view.rerender();
    expect(shownIds(view)).toEqual(["u20", "a20"]);
    expect(view.result.current.earlier).toMatchObject({ more: true, loading: true });

    await act(async () => piece.resolve([{ messageId: "a19", piece: "p", parts: assistantParts }]));
    expect(shownIds(view)).toEqual(["u19", "a19", "u20", "a20"]);
    expect(view.result.current.earlier).toMatchObject({ more: false, loading: false });
  });

  it("keeps the latest turn in view when earlier replies fail to load, and retries them on request", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.rows = [textRow("u21"), textRow("a21", "assistant")];
    mocks.earlier = {
      results: [{ ...textRow("a20b", "assistant"), parts: [], partsPieces: ["q"] }],
      status: "Exhausted",
      loadMore: vi.fn(),
    };
    mocks.hydrate.mockRejectedValueOnce(new Error("offline"));
    const view = renderHook(() => useThreadMessages("t21", true, uncached));
    await waitFor(() => expect(view.result.current.earlier.failed).toBe(true));
    expect(shownIds(view)).toEqual(["u21", "a21"]);
    expect(view.result.current.messageLoadError).toBeNull();

    mocks.hydrate.mockResolvedValueOnce([{ messageId: "a20b", piece: "q", parts: assistantParts }]);
    act(() => view.result.current.earlier.load());
    await waitFor(() => expect(shownIds(view)).toEqual(["a20b", "u21", "a21"]));
  });

  it("does not call a conversation complete while turns are missing in the middle", async () => {
    const turns = (...ids: string[]) => ids.map((id) => textRow(id, id.startsWith("a") ? "assistant" : "user"));
    const page = (results: unknown[], status: string) => ({ results: results.toReversed(), status, loadMore: vi.fn() });
    mocks.rows = turns("u5", "a5");
    mocks.earlier = page(turns("u4", "a4"), "CanLoadMore");
    const view = renderHook(() => useThreadMessages("t23", true, uncached));
    expect(view.result.current.opened).toBe(true);

    mocks.rows = turns("u9", "a9");
    mocks.earlier = page([], "LoadingFirstPage");
    view.rerender();
    expect(shownIds(view)).toEqual(["u4", "a4", "u5", "a5", "u9", "a9"]);
    expect(view.result.current.opened).toBe(false);

    mocks.earlier = page(turns("u4", "a4", "u5", "a5", "u6", "a6", "u7", "a7", "u8", "a8"), "CanLoadMore");
    view.rerender();
    expect(shownIds(view)).toHaveLength(12);
    expect(view.result.current.opened).toBe(true);
  });

  it("loads one more page on request, and every page when the whole history is needed", () => {
    mocks.rows = [textRow("u22")];
    const loadMore = vi.fn();
    mocks.earlier = { results: [textRow("a21b", "assistant")], status: "CanLoadMore", loadMore };
    const view = renderHook(({ wholeHistory }) => useThreadMessages("t22", true, { ...uncached, wholeHistory }), {
      initialProps: { wholeHistory: false },
    });
    expect(loadMore).not.toHaveBeenCalled();
    act(() => view.result.current.earlier.load());
    expect(loadMore).toHaveBeenCalledExactlyOnceWith(20);
    view.rerender({ wholeHistory: true });
    expect(loadMore).toHaveBeenLastCalledWith(100);
  });

  it("keeps history already in view when the live pages start over, and fetches turns missed since the last visit", () => {
    const history = ["u1", "a1", "u2", "a2"].map((id) => textRow(id, id.startsWith("a") ? "assistant" : "user"));
    const idsOf = ({ rows: joined, connected }: ReturnType<typeof joinMessageWindows>) =>
      [joined.map((row) => row.messageId).join(" "), connected];
    const join = (live: typeof history, reachesStart = false) =>
      idsOf(joinMessageWindows(history as never, live as never, reachesStart));

    expect(join(history.slice(2))).toEqual(["u1 a1 u2 a2", true]);
    expect(join([textRow("u4")])).toEqual(["u1 a1 u2 a2 u4", false]);
    expect(join([textRow("a2", "assistant"), textRow("u3"), textRow("u4")])).toEqual(["u1 a1 u2 a2 u3 u4", true]);
    expect(join([textRow("u4")], true)).toEqual(["u4", true]);
  });
});

describe("useKeepThreadsWarm", () => {
  const turn = (id: string, piece: string) => [
    { messageId: `u-${id}`, role: "user", parts: [{ type: "text", text: "hi" }], updatedAt: 1 },
    { messageId: `a-${id}`, role: "assistant", parts: [], partsPieces: [piece], updatedAt: 2 },
  ];
  const storedPiece = async (args: unknown) =>
    (args as { pieces: Array<{ messageId: string; piece: string }> }).pieces.map((piece) => ({ ...piece, parts: assistantParts }));

  it("has a kept thread's latest turn ready on the first render, and lets go of the others", async () => {
    mocks.turns.set("w1", turn("w1", "one"));
    mocks.turns.set("w2", turn("w2", "two"));
    mocks.earlierByThread.set("w1", turn("w1-old", "old-one").reverse());
    mocks.hydrate.mockImplementation(storedPiece);
    const kept = renderHook(({ ids }) => useKeepThreadsWarm(ids), { initialProps: { ids: ["w1", "w2"] } });
    await waitFor(() => expect(mocks.hydrate).toHaveBeenCalledTimes(2), { timeout: 3_000 });
    expect(mocks.query.mock.calls.filter(([name]) => name === "messages:pageEarlierTurns")).toHaveLength(0);

    const firstRender = (threadId: string) => {
      mocks.rows = mocks.turns.get(threadId);
      const renders: unknown[] = [];
      renderHook(() => {
        const { initialMessages } = useThreadMessages(threadId, true, uncached);
        renders.push(initialMessages?.map((message) => message.parts));
      }).unmount();
      return renders[0];
    };
    expect(firstRender("w1")).toEqual([[{ type: "text", text: "hi" }], assistantParts]);
    expect(firstRender("w2")).toEqual([[{ type: "text", text: "hi" }], assistantParts]);

    kept.rerender({ ids: ["w2"] });
    await waitFor(() => expect([...mocks.watchers.keys()].sort()).toEqual(["messages:listLatestTurn w2", "threads:get w2"]), { timeout: 3_000 });
    kept.unmount();
    expect(mocks.watchers.size).toBe(0);
  });

  it("caps warming to 5 threads even when passed 30, and never hydrates earlier turns", async () => {
    const ids = Array.from({ length: 30 }, (_, index) => `cap-${index + 1}`);
    for (const id of ids) {
      mocks.turns.set(id, turn(id, `latest-${id}`));
      mocks.earlierByThread.set(id, turn(`${id}-earlier`, `earlier-${id}`).reverse());
    }
    mocks.hydrate.mockImplementation(storedPiece);
    vi.useFakeTimers();
    const kept = renderHook(() => useKeepThreadsWarm(ids));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });

    expect([...mocks.watchers.keys()].sort()).toEqual([
      "messages:listLatestTurn cap-1",
      "messages:listLatestTurn cap-2",
      "messages:listLatestTurn cap-3",
      "messages:listLatestTurn cap-4",
      "messages:listLatestTurn cap-5",
      "threads:get cap-1",
      "threads:get cap-2",
      "threads:get cap-3",
      "threads:get cap-4",
      "threads:get cap-5",
    ]);
    expect(mocks.hydrate).toHaveBeenCalledTimes(5);
    expect(mocks.query.mock.calls.filter(([name]) => name === "messages:pageEarlierTurns")).toHaveLength(0);
    kept.unmount();
  });

  it("skips hydrating an actively streaming reply while SSE is active, then hydrates once the stream ends", async () => {
    const streamingTurn = (pieces: string[]) => [
      { messageId: "u-ws", role: "user", parts: [{ type: "text", text: "hi" }], updatedAt: 1 },
      { messageId: "a-ws", role: "assistant", parts: [], partsPieces: pieces, updatedAt: 2 },
    ];
    mocks.turns.set("w-stream", streamingTurn(["p1"]));
    mocks.hydrate.mockImplementation(storedPiece);
    vi.useFakeTimers();

    const stream = renderHook(
      ({ messageId, delivered }: { messageId?: string; delivered: number }) =>
        useStreamingReply("w-stream", messageId, delivered),
      { initialProps: { messageId: "a-ws" as string | undefined, delivered: 1 } },
    );
    const kept = renderHook(() => useKeepThreadsWarm(["w-stream"]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    expect(mocks.watchers.has("messages:listLatestTurn w-stream")).toBe(true);
    expect(mocks.hydrate).not.toHaveBeenCalled();

    mocks.turns.set("w-stream", streamingTurn(["p1", "p2"]));
    stream.rerender({ messageId: "a-ws", delivered: 2 });
    await act(async () => {
      mocks.watchers.get("messages:listLatestTurn w-stream")?.();
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(mocks.hydrate).not.toHaveBeenCalled();

    stream.rerender({ messageId: undefined, delivered: 2 });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.hydrate).toHaveBeenCalledExactlyOnceWith({
      threadId: "w-stream",
      pieces: [
        { messageId: "a-ws", piece: "p1" },
        { messageId: "a-ws", piece: "p2" },
      ],
      deferToolContent: true,
    });
    kept.unmount();
    stream.unmount();
  });
});

describe("prefetchThread", () => {
  const turn = (id: string, piece: string) => [
    { messageId: `u-${id}`, role: "user", parts: [{ type: "text", text: `prompt-${id}` }], updatedAt: 1 },
    { messageId: `a-${id}`, role: "assistant", parts: [], partsPieces: [piece], updatedAt: 2 },
  ];
  const storedPiece = async (args: unknown) =>
    (args as { pieces: Array<{ messageId: string; piece: string }> }).pieces.map((piece) => ({ ...piece, parts: assistantParts }));

  it("prewarms and hydrates both the latest turn and earlier turns on demand", async () => {
    mocks.turns.set("pf-1", turn("pf-1-latest", "pf-latest"));
    mocks.earlierByThread.set("pf-1", turn("pf-1-old", "pf-old").reverse());
    mocks.hydrate.mockImplementation(storedPiece);

    await prefetchThread(convex as never, "pf-1");

    expect(mocks.prewarmQuery.mock.calls).toEqual([
      ["threads:get", { threadId: "pf-1" }],
      ["messages:listLatestTurn", { threadId: "pf-1" }],
    ]);
    expect(mocks.query.mock.calls.map(([name]) => name)).toEqual([
      "messages:listLatestTurn",
      "messages:pageEarlierTurns",
    ]);
    expect(mocks.hydrate.mock.calls.map((call) => (call as unknown[])[0])).toEqual([
      { threadId: "pf-1", pieces: [{ messageId: "a-pf-1-latest", piece: "pf-latest" }], deferToolContent: true },
      { threadId: "pf-1", pieces: [{ messageId: "a-pf-1-old", piece: "pf-old" }], deferToolContent: true },
    ]);

    mocks.rows = undefined;
    const view = renderHook(() => useThreadMessages("pf-1", true, cached));
    expect(view.result.current.initialMessages?.map((message) => message.id)).toEqual([
      "u-pf-1-old",
      "a-pf-1-old",
      "u-pf-1-latest",
      "a-pf-1-latest",
    ]);
    expect(mocks.hydrate).toHaveBeenCalledTimes(2);
  });

  it("skips hydrating an actively streaming reply during hover prefetch", async () => {
    mocks.turns.set("pf-stream", turn("pf-stream-live", "live-piece"));
    mocks.earlierByThread.set("pf-stream", turn("pf-stream-old", "old-piece").reverse());
    mocks.hydrate.mockImplementation(storedPiece);

    const stream = renderHook(() => useStreamingReply("pf-stream", "a-pf-stream-live", "chunk"));
    await prefetchThread(convex as never, "pf-stream");

    expect(mocks.hydrate.mock.calls.map((call) => (call as unknown[])[0])).toEqual([
      { threadId: "pf-stream", pieces: [{ messageId: "a-pf-stream-old", piece: "old-piece" }], deferToolContent: true },
    ]);
    stream.unmount();
  });
});
