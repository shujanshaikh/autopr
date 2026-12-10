import { api } from "@autopr/backend/convex/_generated/api";
import {
  assistantBlobKey,
  assistantBlobRequest,
  missingAssistantBlobs,
  type AssistantBlobRequest,
} from "@autopr/shared/assistant-blob";
import { r2KeyOf } from "@autopr/shared/prompt-file-part";
import { type ConvexReactClient, useAction, useConvex, useQuery } from "convex/react";
import { useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";

import { toUIMessage, type StoredMessageRow } from "#/lib/chat-messages";

type PartsCache = Record<string, StoredMessageRow["parts"]>;

type MessageLoadState = {
  partsByKey: PartsCache;
  error: Error | null;
};

type MessageLoadAction =
  | { type: "clearError" }
  | { type: "loaded"; parts: Array<AssistantBlobRequest & { parts: StoredMessageRow["parts"] }> }
  | { type: "failed"; error: Error };

type HydratedParts = Array<AssistantBlobRequest & { parts: StoredMessageRow["parts"]; unavailable?: boolean }>;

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

function rememberParts(parts: HydratedParts) {
  for (const result of parts) {
    if (!result.unavailable && !hasUploadedFiles(result.parts)) cachedParts[assistantBlobKey(result)] = result.parts;
  }
}

function rememberMessages(threadId: string, messages: StoredMessageRow[]) {
  const cacheable = messages.length > 0 && messages.every((message) => {
    const blob = assistantBlobRequest(message);
    return !hasUploadedFiles(message.parts) && (!blob || cachedParts[assistantBlobKey(blob)] !== undefined);
  });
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
  const kept = new Set([...cachedMessages.values()].flatMap((rows) => rows.flatMap((row) => {
    const blob = assistantBlobRequest(row);
    return blob ? [assistantBlobKey(blob)] : [];
  })));
  for (const key of Object.keys(cachedParts)) {
    if (!kept.has(key)) delete cachedParts[key];
  }
}

const hydratedRows = (rows: StoredMessageRow[], streamingReplyId?: string) =>
  streamingReplyId === undefined ? rows : rows.filter((row) => row.messageId !== streamingReplyId);

function withStoredParts(rows: StoredMessageRow[], partsByKey: PartsCache, streamingReplyId?: string) {
  if (missingAssistantBlobs(hydratedRows(rows, streamingReplyId), partsByKey).length > 0) return undefined;
  return rows.map((row) => {
    const blob = assistantBlobRequest(row);
    return blob ? { ...row, parts: partsByKey[assistantBlobKey(blob)] ?? row.parts } : row;
  });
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
      const blobs = missingAssistantBlobs(rows, cachedParts);
      if (blobs.length > 0) rememberParts(await convex.action(api.messages.hydrateAssistantParts, { threadId, blobs }));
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
  blobs: AssistantBlobRequest[],
  hydrate: (args: { threadId: string; blobs: AssistantBlobRequest[] }) => Promise<HydratedParts>,
) {
  await prefetches.get(threadId);
  const missing = blobs.filter((blob) => cachedParts[assistantBlobKey(blob)] === undefined);
  const missingSet = new Set(missing);
  const hydrated = missing.length > 0 ? await hydrate({ threadId, blobs: missing }) : [];
  rememberParts(hydrated);
  const cached = blobs.flatMap((blob) => {
    const parts = cachedParts[assistantBlobKey(blob)];
    return parts && !missingSet.has(blob) ? [{ ...blob, parts }] : [];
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
      for (const result of action.parts) partsByKey[assistantBlobKey(result)] = result.parts;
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
      const blob = assistantBlobRequest(message);
      if (!blob) continue;
      const key = assistantBlobKey(blob);
      const parts = view[key] ?? cachedParts[key];
      if (parts) view[key] = parts;
    }
    return view;
  }, [dbMessages, loadedParts]);
  const [lastComplete, setLastComplete] = useState<{ threadId: string; messages: StoredMessageRow[] }>();
  const missingBlobs = useMemo(
    () => missingAssistantBlobs(hydratedRows(dbMessages ?? EMPTY_STORED_MESSAGES, streamingReplyId), partsByKey),
    [dbMessages, partsByKey, streamingReplyId],
  );
  const completeMessages = useMemo(() => {
    if (dbMessages === undefined || missingBlobs.length > 0) return undefined;
    if (dbMessages.length === 0) return EMPTY_STORED_MESSAGES;
    return withStoredParts(dbMessages, partsByKey, streamingReplyId);
  }, [dbMessages, missingBlobs.length, partsByKey, streamingReplyId]);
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
    if (!enabled || dbMessages === undefined || missingBlobs.length === 0) return;

    let cancelled = false;
    void loadAssistantParts(threadId, missingBlobs, hydrateAssistantParts)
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
  }, [dbMessages, enabled, hydrateAssistantParts, missingBlobs, threadId]);

  const lastRow = dbMessages?.at(-1);
  const lastReplyPersisted = dbMessages === undefined
    ? undefined
    : lastRow?.role === "assistant" && (lastRow.parts.length > 0 || Boolean(lastRow.partsR2Key));

  return { dbMessages, initialMessages, lastReplyPersisted, messageLoadError: error };
}
