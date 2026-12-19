import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type FunctionReference, getFunctionName } from "convex/server";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

import { restoreHistory, useChangesData, useThreadData } from "./useThreadData";

const messages = Array.from({ length: 12 }, (_, i) => [
  { messageId: `u${i}`, role: "user", parts: [] },
  { messageId: `a${i}`, role: "assistant", parts: [], partsPieces: ["piece"] },
]).flat();
const loadMore = vi.fn();

it("keeps loaded turns visible while new cursors catch up after a turn starts", () => {
  const previous = messages.slice(0, -2);
  expect(restoreHistory(previous, undefined).rows).toBe(previous);
  const refreshed = messages.slice(2);
  expect(restoreHistory(previous, refreshed)).toEqual({ rows: messages, missing: 2 });
  expect(restoreHistory(previous, messages)).toEqual({ rows: messages, missing: 0 });
});

vi.mock("convex/react", () => ({
  useAction: () => vi.fn(),
  useQuery(query: FunctionReference<"query">) {
    switch (getFunctionName(query)) {
      case "messages:listLatestTurn": return messages.slice(-2);
      case "messages:listEarlierTurns": return messages.slice(0, -2);
      default: return {};
    }
  },
  usePaginatedQuery(query: FunctionReference<"query">, _args: unknown, { initialNumItems }: { initialNumItems: number }) {
    expect(getFunctionName(query)).toBe("messages:pageEarlierTurns");
    const results = messages.slice(0, -2).reverse().slice(0, initialNumItems);
    return { results, status: "CanLoadMore", loadMore };
  },
}));

it("limits chat hydration to the latest turn and one chronological page while Changes gets every turn", () => {
  const client = new QueryClient();
  const ids = messages.map((row) => row.messageId);
  function Chat() {
    const { messages, loadEarlier } = useThreadData("project", "thread");
    expect(messages.map((row) => row.messageId)).toEqual(ids.slice(-22));
    loadEarlier?.();
    return null;
  }
  function Changes() {
    const { messages } = useChangesData("project", "thread");
    expect(messages.map((row) => row.messageId)).toEqual(ids);
    return null;
  }
  renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Chat)));
  expect(loadMore).toHaveBeenCalledWith(20);
  expect(client.getQueryCache().getAll()).toHaveLength(11);
  renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Changes)));
  expect(client.getQueryCache().getAll()).toHaveLength(12);
});
