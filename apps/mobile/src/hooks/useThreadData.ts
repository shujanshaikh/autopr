import { api } from "@autopr/backend/convex/_generated/api";
import { assembleAssistantParts, missingAssistantPieces } from "@autopr/shared/assistant-pieces";
import { useQueries } from "@tanstack/react-query";
import type { UIMessage } from "ai";
import { useAction, usePaginatedQuery, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { useEffect, useMemo, useState } from "react";

import { combineThreadPieces, threadPieceQueries } from "../lib/threadPieces";

const PAGE_SIZE = 20;
type Messages = FunctionReturnType<typeof api.messages.listEarlierTurns>;

export function restoreHistory<Row extends { messageId: string }>(previous: Row[] | undefined, live: Row[] | undefined) {
  const oldest = previous?.[0];
  if (!previous || !oldest || live?.some((row) => row.messageId === oldest.messageId)) {
    return { rows: live, missing: 0 };
  }
  const missing = previous.findIndex((row) => row.messageId === live?.[0]?.messageId);
  if (!live || missing < 0) return { rows: previous, missing: PAGE_SIZE };
  return { rows: [...previous.slice(0, missing), ...live], missing };
}

export function useThreadData(projectId: string, threadId: string) {
  const latest = useQuery(api.messages.listLatestTurn, { threadId });
  const { results, status, loadMore } = usePaginatedQuery(
    api.messages.pageEarlierTurns,
    { threadId },
    { initialNumItems: PAGE_SIZE },
  );
  const live = useMemo(
    () => latest && status !== "LoadingFirstPage" ? [...results].reverse().concat(latest) : undefined,
    [latest, results, status],
  );
  const [shown, setShown] = useState<{ threadId: string; rows: Messages; reachedStart: boolean }>();
  const known = shown?.threadId === threadId ? shown : undefined;
  const reachedStart = status === "Exhausted" || Boolean(known?.reachedStart && known.rows.length);
  const previous = status !== "Exhausted" ? known?.rows : undefined;
  const { rows, missing } = useMemo(() => restoreHistory(previous, live), [previous, live]);
  useEffect(() => {
    if (!missing && live) setShown({ threadId, rows: live, reachedStart });
    if (missing && status === "CanLoadMore") loadMore(Math.min(missing, PAGE_SIZE));
  }, [live, loadMore, missing, reachedStart, status, threadId]);
  const data = useThreadMessages(projectId, threadId, rows);
  return {
    ...data,
    hasEarlier: !reachedStart,
    loadEarlier: status === "CanLoadMore" && !missing ? () => loadMore(PAGE_SIZE) : undefined,
  };
}

export function useChangesData(projectId: string, threadId: string) {
  const earlier = useQuery(api.messages.listEarlierTurns, { threadId });
  const latest = useQuery(api.messages.listLatestTurn, { threadId });
  const stored = useMemo(() => earlier && latest ? [...earlier, ...latest] : undefined, [earlier, latest]);
  return useThreadMessages(projectId, threadId, stored);
}

function useThreadMessages(projectId: string, threadId: string, stored: Messages | undefined) {
  const project = useQuery(api.projects.get, { projectId });
  const thread = useQuery(api.threads.get, { threadId });
  const hydrate = useAction(api.messages.hydrateAssistantParts);
  const queries = useMemo(
    () => threadPieceQueries(threadId, missingAssistantPieces(stored ?? [], {}), hydrate),
    [hydrate, stored, threadId],
  );
  const { hydrated, hydrationError } = useQueries({ queries, combine: combineThreadPieces });

  const messages = useMemo(() => (stored ?? []).map((message) => {
    const parts: UIMessage["parts"] = message.parts;
    return { ...message, parts: assembleAssistantParts({ ...message, parts }, hydrated) ?? [] };
  }), [hydrated, stored]);

  return {
    project,
    thread,
    messages,
    hydrationError,
    loading: project === undefined || thread === undefined || stored === undefined,
  };
}
