import { api } from "@autopr/backend/convex/_generated/api";
import {
  assembleAssistantParts,
  assistantPieces,
  missingAssistantPieces,
  pieceCacheKey,
  type AssistantPieceRequest,
} from "@autopr/shared/assistant-pieces";
import { r2KeyOf } from "@autopr/shared/prompt-file-part";
import { type ConvexReactClient, useAction, useConvex, useQuery } from "convex/react";
import { useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";

import { toUIMessage, type StoredMessageRow } from "#/lib/chat-messages";

type PartsCache = Record<string, StoredMessageRow["parts"]>;

type MessageLoadState = {
  partsByKey: PartsCache;
  error: Error | null;
};

type HydratedParts = Array<AssistantPieceRequest & { parts: StoredMessageRow["parts"]; unavailable?: boolean }>;

type MessageLoadAction =
  | { type: "clearError" }
  | { type: "loaded"; parts: HydratedParts }
  | { type: "failed"; error: Error };

const EMPTY_STORED_MESSAGES: StoredMessageRow[] = [];
const INITIAL_MESSAGE_LOAD_STATE: MessageLoadState = { partsByKey: {}, error: null };
const CACHED_THREADS = 30;
const PREFETCH_FRESH_MS = 15_000;
const WARM_THREADS = 5;
const cachedParts: PartsCache = {};
const cachedMessages = new Map<string, StoredMessageRow[]>();
const prefetchedAt = new Map<string, number>();
const prefetches = new Map<string, Promise<void>>();

const STALLED_STREAM_MS = 6_000;
const streamingReplies = new Map<string, string>();
const streamingListeners = new Set<() => void>();

function subscribeStreamingReplies(listener: () => void) {
  streamingListeners.add(listener);
  return () => {
    streamingListeners.delete(listener);
  };
}

function setStreamingReply(threadId: string, messageId: string | undefined) {
  if (messageId === undefined) streamingReplies.delete(threadId);
  else streamingReplies.set(threadId, messageId);
  for (const listener of streamingListeners) listener();
}

export function useStreamingReply(threadId: string, messageId: string | undefined, delivered: unknown) {
  useEffect(() => {
    if (messageId === undefined) return;
    setStreamingReply(threadId, messageId);
    const stalled = setTimeout(() => setStreamingReply(threadId, undefined), STALLED_STREAM_MS);
    return () => clearTimeout(stalled);
  }, [threadId, messageId, delivered]);
  useEffect(() => () => setStreamingReply(threadId, undefined), [threadId, messageId]);
}

const hasUploadedFiles = (parts: StoredMessageRow["parts"]) => parts.some((part) => r2KeyOf(part) !== null);

const pieceKeysOf = (row: StoredMessageRow) =>
  assistantPieces(row).map((piece) => pieceCacheKey({ messageId: row.messageId, piece }));

function rememberParts(parts: HydratedParts) {
  for (const result of parts) {
    if (!result.unavailable && !hasUploadedFiles(result.parts)) cachedParts[pieceCacheKey(result)] = result.parts;
  }
}

function rememberMessages(threadId: string, messages: StoredMessageRow[]) {
  const cacheable = messages.length > 0 && messages.every((message) =>
    !hasUploadedFiles(message.parts) && pieceKeysOf(message).every((key) => cachedParts[key] !== undefined));
  if (!cacheable) {
    cachedMessages.delete(threadId);
    return;
  }
  cachedMessages.delete(threadId);
  cachedMessages.set(threadId, messages);
  if (cachedMessages.size > CACHED_THREADS) {
    const oldest = cachedMessages.keys().next().value;
    if (oldest !== undefined) cachedMessages.delete(oldest);
  }
  const kept = new Set([...cachedMessages.values()].flatMap((rows) => rows.flatMap(pieceKeysOf)));
  for (const key of Object.keys(cachedParts)) {
    if (!kept.has(key)) delete cachedParts[key];
  }
}

const hydratedRows = (rows: StoredMessageRow[], streamingReplyId?: string) =>
  streamingReplyId === undefined ? rows : rows.filter((row) => row.messageId !== streamingReplyId);

function withStoredParts(rows: StoredMessageRow[], partsByKey: PartsCache, streamingReplyId?: string) {
  const assembled: StoredMessageRow[] = [];
  for (const row of rows) {
    const parts = assembleAssistantParts(row, partsByKey);
    if (parts === undefined && row.messageId !== streamingReplyId) return undefined;
    assembled.push(parts === row.parts ? row : { ...row, parts: parts ?? [] });
  }
  return assembled;
}

export function prefetchThread(convex: ConvexReactClient, threadId: string) {
  const now = Date.now();
  if (prefetches.has(threadId) || now - (prefetchedAt.get(threadId) ?? 0) < PREFETCH_FRESH_MS) return;
  prefetchedAt.set(threadId, now);
  convex.prewarmQuery({ query: api.threads.get, args: { threadId } });
  convex.prewarmQuery({ query: api.messages.listEarlierTurns, args: { threadId } });
  convex.prewarmQuery({ query: api.messages.listLatestTurn, args: { threadId } });
  const prefetch = Promise.all([
    convex.query(api.messages.listEarlierTurns, { threadId }),
    convex.query(api.messages.listLatestTurn, { threadId }),
  ])
    .then(async ([earlier, latest]) => {
      const rows = [...earlier, ...latest];
      const pieces = missingAssistantPieces(rows, cachedParts);
      if (pieces.length > 0) rememberParts(await convex.action(api.messages.hydrateAssistantParts, { threadId, pieces, deferToolContent: true }));
      const complete = withStoredParts(rows, cachedParts);
      if (complete) rememberMessages(threadId, complete);
    })
    .catch(() => {
      prefetchedAt.delete(threadId);
    })
    .finally(() => prefetches.delete(threadId));
  prefetches.set(threadId, prefetch);
}

export function useWarmRecentThreads(threads: ReadonlyArray<{ threadId: string; updatedAt: number }> | undefined) {
  const convex = useConvex();
  const warmed = useRef(false);
  useEffect(() => {
    if (warmed.current || !threads) return;
    const warm = () => {
      warmed.current = true;
      const recent = [...threads].sort((left, right) => right.updatedAt - left.updatedAt).slice(0, WARM_THREADS);
      for (const thread of recent) prefetchThread(convex, thread.threadId);
    };
    if (typeof requestIdleCallback === "function") {
      const handle = requestIdleCallback(warm, { timeout: 2_000 });
      return () => cancelIdleCallback(handle);
    }
    const handle = setTimeout(warm, 500);
    return () => clearTimeout(handle);
  }, [convex, threads]);
}

async function loadAssistantParts(
  threadId: string,
  pieces: AssistantPieceRequest[],
  hydrate: (args: { threadId: string; pieces: AssistantPieceRequest[]; deferToolContent: boolean }) => Promise<HydratedParts>,
) {
  await prefetches.get(threadId);
  const missing = pieces.filter((piece) => cachedParts[pieceCacheKey(piece)] === undefined);
  const missingSet = new Set(missing);
  const hydrated = missing.length > 0 ? await hydrate({ threadId, pieces: missing, deferToolContent: true }) : [];
  rememberParts(hydrated);
  const cached = pieces.flatMap((piece) => {
    const parts = cachedParts[pieceCacheKey(piece)];
    return parts && !missingSet.has(piece) ? [{ ...piece, parts }] : [];
  });
  return [...cached, ...hydrated];
}

function messageLoadReducer(state: MessageLoadState, action: MessageLoadAction): MessageLoadState {
  switch (action.type) {
    case "clearError":
      if (state.error === null) return state;
      return { ...state, error: null };
    case "loaded": {
      const partsByKey = { ...state.partsByKey };
      for (const result of action.parts) partsByKey[pieceCacheKey(result)] = result.parts;
      return { partsByKey, error: null };
    }
    case "failed":
      return { ...state, error: action.error };
  }
}

export type ThreadMessagesState = ReturnType<typeof useThreadMessages>;

export function useStoredThreadMessages(threadId: string, enabled = true) {
  const args = enabled ? { threadId } : "skip";
  const earlier = useQuery(api.messages.listEarlierTurns, args);
  const latest = useQuery(api.messages.listLatestTurn, args);
  return useMemo(() => earlier && latest ? [...earlier, ...latest] : undefined, [earlier, latest]);
}

export function useThreadMessages(threadId: string, enabled: boolean, showCached: boolean) {
  const dbMessages = useStoredThreadMessages(threadId, enabled);
  const hydrateAssistantParts = useAction(api.messages.hydrateAssistantParts);
  const streamingReplyId = useSyncExternalStore(subscribeStreamingReplies, () => streamingReplies.get(threadId), () => undefined);
  const [{ partsByKey: loadedParts, error }, dispatch] = useReducer(messageLoadReducer, INITIAL_MESSAGE_LOAD_STATE);
  const partsByKey = useMemo(() => {
    const view: PartsCache = { ...loadedParts };
    for (const message of dbMessages ?? EMPTY_STORED_MESSAGES) {
      for (const key of pieceKeysOf(message)) {
        const parts = view[key] ?? cachedParts[key];
        if (parts) view[key] = parts;
      }
    }
    return view;
  }, [dbMessages, loadedParts]);
  const [lastComplete, setLastComplete] = useState<{ threadId: string; messages: StoredMessageRow[] }>();
  const missingPieces = useMemo(
    () => missingAssistantPieces(hydratedRows(dbMessages ?? EMPTY_STORED_MESSAGES, streamingReplyId), partsByKey),
    [dbMessages, partsByKey, streamingReplyId],
  );
  const completeMessages = useMemo(() => {
    if (dbMessages === undefined || missingPieces.length > 0) return undefined;
    if (dbMessages.length === 0) return EMPTY_STORED_MESSAGES;
    return withStoredParts(dbMessages, partsByKey, streamingReplyId);
  }, [dbMessages, missingPieces.length, partsByKey, streamingReplyId]);
  if (completeMessages !== undefined && lastComplete?.messages !== completeMessages) {
    setLastComplete({ threadId, messages: completeMessages });
  }
  useEffect(() => {
    if (completeMessages !== undefined) rememberMessages(threadId, completeMessages);
  }, [completeMessages, threadId]);

  const displayMessages = completeMessages
    ?? (lastComplete?.threadId === threadId ? lastComplete.messages : undefined)
    ?? (showCached ? cachedMessages.get(threadId) : undefined);
  const initialMessages = useMemo(() => displayMessages?.map(toUIMessage), [displayMessages]);

  useEffect(() => {
    dispatch({ type: "clearError" });
    if (!enabled || dbMessages === undefined || missingPieces.length === 0) return;

    let cancelled = false;
    void loadAssistantParts(threadId, missingPieces, hydrateAssistantParts)
      .then((parts) => {
        if (!cancelled) dispatch({ type: "loaded", parts });
      })
      .catch((error) => {
        if (cancelled) return;
        console.error("Failed to load thread messages", error);
        dispatch({
          type: "failed",
          error: error instanceof Error ? error : new Error("Could not load thread messages."),
        });
      });

    return () => {
      cancelled = true;
    };
  }, [dbMessages, enabled, hydrateAssistantParts, missingPieces, threadId]);

  const lastRow = dbMessages?.at(-1);
  const lastReplyPersisted = dbMessages === undefined
    ? undefined
    : lastRow?.role === "assistant" && (lastRow.parts.length > 0 || assistantPieces(lastRow).length > 0);

  return { dbMessages, initialMessages, lastReplyPersisted, messageLoadError: error };
}
