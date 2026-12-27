import { api } from "@autopr/backend/convex/_generated/api";
import {
  assembleAssistantParts,
  assistantPieces,
  missingAssistantPieces,
  pieceCacheKey,
  type AssistantPieceRequest,
} from "@autopr/shared/assistant-pieces";
import { r2KeyOf } from "@autopr/shared/prompt-file-part";
import { type ConvexReactClient, useAction, useConvex, usePaginatedQuery, useQuery } from "convex/react";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { toUIMessage, type StoredMessageRow } from "#/lib/chat-messages";

type PartsCache = Record<string, StoredMessageRow["parts"]>;

type HydratedParts = Array<AssistantPieceRequest & { parts: StoredMessageRow["parts"]; unavailable?: boolean }>;
type HydrateParts = (args: { threadId: string; pieces: AssistantPieceRequest[]; deferToolContent: boolean }) => Promise<HydratedParts>;

const EMPTY_STORED_MESSAGES: StoredMessageRow[] = [];
const EARLIER_PAGE_MESSAGES = 20;
const WHOLE_HISTORY_PAGE_MESSAGES = 100;
const CACHED_THREADS = 40;
const PREFETCH_FRESH_MS = 15_000;
const WARM_THREADS = 5;
const WARM_AT_ONCE = 4;
const WARM_PAUSE_MS = 5_000;
const cachedParts: PartsCache = {};
const cachedMessages = new Map<string, StoredMessageRow[]>();
const warmPieceKeys = new Map<string, string[]>();
const prefetchedAt = new Map<string, number>();
const prefetches = new Set<string>();
const loadingPieces = new Map<string, Promise<HydratedParts>>();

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
  const kept = new Set([
    ...[...cachedMessages.values()].flatMap((rows) => rows.flatMap(pieceKeysOf)),
    ...[...warmPieceKeys.values()].flat(),
  ]);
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

function readySuffix(rows: StoredMessageRow[], partsByKey: PartsCache) {
  const firstReady = rows.findLastIndex((row) => assembleAssistantParts(row, partsByKey) === undefined) + 1;
  return withStoredParts(rows.slice(firstReady), partsByKey) ?? EMPTY_STORED_MESSAGES;
}

export function joinMessageWindows(known: StoredMessageRow[], live: StoredMessageRow[], reachesStart: boolean) {
  const newestKnown = known.at(-1);
  if (!newestKnown) return { rows: live, connected: true };
  const turnsMissingBetween = !reachesStart && !live.some((row) => row.messageId === newestKnown.messageId);
  if (turnsMissingBetween) {
    const knownIds = new Set(known.map((row) => row.messageId));
    return { rows: [...known, ...live.filter((row) => !knownIds.has(row.messageId))], connected: false };
  }
  const start = known.findIndex((row) => row.messageId === live[0]?.messageId);
  const rows = start > 0 ? [...known.slice(0, start), ...live] : live;
  const unchanged = rows.length === known.length && rows.every((row, index) => row === known[index]);
  return { rows: unchanged ? known : rows, connected: true };
}

async function loadAssistantParts(threadId: string, pieces: AssistantPieceRequest[], hydrate: HydrateParts) {
  const unrequested = pieces.filter((piece) => {
    const key = pieceCacheKey(piece);
    return cachedParts[key] === undefined && !loadingPieces.has(key);
  });
  if (unrequested.length > 0) {
    const load = hydrate({ threadId, pieces: unrequested, deferToolContent: true })
      .then((parts) => {
        rememberParts(parts);
        return parts;
      })
      .finally(() => {
        for (const piece of unrequested) loadingPieces.delete(pieceCacheKey(piece));
      });
    for (const piece of unrequested) loadingPieces.set(pieceCacheKey(piece), load);
  }
  const wanted = new Set(pieces.map(pieceCacheKey));
  const cached = pieces.flatMap((piece) => {
    const parts = cachedParts[pieceCacheKey(piece)];
    return parts ? [{ ...piece, parts }] : [];
  });
  const loads = new Set(pieces.flatMap((piece) => loadingPieces.get(pieceCacheKey(piece)) ?? []));
  const loaded = (await Promise.all(loads)).flat().filter((result) => wanted.has(pieceCacheKey(result)));
  return [...cached, ...loaded];
}

async function warmMessages(convex: ConvexReactClient, threadId: string, rows: StoredMessageRow[]) {
  const streamingReplyId = streamingReplies.get(threadId);
  const pieces = missingAssistantPieces(hydratedRows(rows, streamingReplyId), cachedParts);
  if (pieces.length > 0) {
    await loadAssistantParts(threadId, pieces, (args) => convex.action(api.messages.hydrateAssistantParts, args));
  }
  if (streamingReplyId !== undefined) return;
  const complete = withStoredParts(rows, cachedParts);
  if (!complete) return;
  const joined = joinMessageWindows(cachedMessages.get(threadId) ?? EMPTY_STORED_MESSAGES, complete, false);
  rememberMessages(threadId, joined.connected ? joined.rows : complete);
}

async function warmLatestTurn(convex: ConvexReactClient, threadId: string) {
  const latest = await convex.query(api.messages.listLatestTurn, { threadId });
  await warmMessages(convex, threadId, latest);
  return latest;
}

export async function prefetchThread(convex: ConvexReactClient, threadId: string) {
  const now = Date.now();
  if (prefetches.has(threadId) || now - (prefetchedAt.get(threadId) ?? 0) < PREFETCH_FRESH_MS) return;
  prefetchedAt.set(threadId, now);
  prefetches.add(threadId);
  convex.prewarmQuery({ query: api.threads.get, args: { threadId } });
  convex.prewarmQuery({ query: api.messages.listLatestTurn, args: { threadId } });

  try {
    const latest = await warmLatestTurn(convex, threadId);
    if (latest.length === 0) return;
    const { page } = await convex.query(api.messages.pageEarlierTurns, {
      threadId,
      paginationOpts: { numItems: EARLIER_PAGE_MESSAGES, cursor: null },
    });
    const latestIds = new Set(latest.map((row) => row.messageId));
    await warmMessages(convex, threadId, [...page.filter((row) => !latestIds.has(row.messageId)).reverse(), ...latest]);
  } catch {
    prefetchedAt.delete(threadId);
  } finally {
    prefetches.delete(threadId);
  }
}

function keepThreadWarm(convex: ConvexReactClient, threadId: string) {
  const latestTurn = convex.watchQuery(api.messages.listLatestTurn, { threadId });
  let pause: ReturnType<typeof setTimeout> | undefined;
  let changedWhilePaused = false;
  let skippedStreaming = false;
  const latestRows = () => {
    try {
      return latestTurn.localQueryResult();
    } catch {
      return undefined;
    }
  };
  const warm = () => {
    if (pause !== undefined) {
      changedWhilePaused = true;
      return;
    }
    const rows = latestRows();
    if (!rows) return;
    warmPieceKeys.set(threadId, rows.flatMap(pieceKeysOf));
    const streamingReplyId = streamingReplies.get(threadId);
    const pieces = missingAssistantPieces(hydratedRows(rows, streamingReplyId), cachedParts);
    skippedStreaming = streamingReplyId !== undefined
      && missingAssistantPieces(rows, cachedParts).length > pieces.length;
    if (pieces.length === 0) return;
    pause = setTimeout(() => {
      pause = undefined;
      if (!changedWhilePaused) return;
      changedWhilePaused = false;
      warm();
    }, WARM_PAUSE_MS);
    loadAssistantParts(threadId, pieces, (args) => convex.action(api.messages.hydrateAssistantParts, args))
      .catch((error) => console.error("Failed to keep a thread ready to open", error));
  };
  const stopWatching = [
    latestTurn.onUpdate(warm),
    convex.watchQuery(api.threads.get, { threadId }).onUpdate(() => undefined),
    subscribeStreamingReplies(() => {
      if (skippedStreaming && streamingReplies.get(threadId) === undefined) warm();
    }),
  ];
  warm();
  return () => {
    clearTimeout(pause);
    for (const stop of stopWatching) stop();
    warmPieceKeys.delete(threadId);
  };
}

function threadWarmer(convex: ConvexReactClient) {
  const warm = new Map<string, () => void>();
  let wanted: readonly string[] = [];
  let warming = false;
  const nextCold = () => wanted.find((threadId) => !warm.has(threadId));
  const warmLatestTurns = async () => {
    for (let threadId = nextCold(); threadId !== undefined; threadId = nextCold()) {
      warm.set(threadId, keepThreadWarm(convex, threadId));
      await warmLatestTurn(convex, threadId).catch(() => undefined);
    }
  };
  const warmWanted = async () => {
    if (warming) return;
    warming = true;
    while (nextCold() !== undefined) {
      await Promise.all(Array.from({ length: WARM_AT_ONCE }, warmLatestTurns));
    }
    warming = false;
  };
  return (threadIds: readonly string[]) => {
    wanted = threadIds;
    for (const [threadId, stop] of warm) {
      if (threadIds.includes(threadId)) continue;
      stop();
      warm.delete(threadId);
    }
    void warmWanted();
  };
}

export function useKeepThreadsWarm(threadIds: readonly string[] | undefined) {
  const convex = useConvex();
  const keepWarm = useMemo(() => threadWarmer(convex), [convex]);
  useEffect(() => {
    if (!threadIds || threadIds.length === 0) {
      keepWarm([]);
      return;
    }
    const start = () => keepWarm(threadIds.slice(0, WARM_THREADS));
    if (typeof requestIdleCallback === "function") {
      const handle = requestIdleCallback(start, { timeout: 2_000 });
      return () => cancelIdleCallback(handle);
    }
    const handle = setTimeout(start, 500);
    return () => clearTimeout(handle);
  }, [keepWarm, threadIds]);
  useEffect(() => () => keepWarm([]), [keepWarm]);
}

function useAssistantPieces(
  threadId: string,
  missing: AssistantPieceRequest[],
  onLoaded: (parts: HydratedParts) => void,
) {
  const hydrate = useAction(api.messages.hydrateAssistantParts);
  const [failure, setFailure] = useState<{ missing: AssistantPieceRequest[]; error: Error }>();
  const error = failure?.missing === missing ? failure.error : null;

  useEffect(() => {
    if (missing.length === 0 || error) return;
    let cancelled = false;
    loadAssistantParts(threadId, missing, hydrate)
      .then((parts) => {
        if (!cancelled) onLoaded(parts);
      })
      .catch((cause) => {
        if (cancelled) return;
        console.error("Failed to load thread messages", cause);
        setFailure({ missing, error: cause instanceof Error ? cause : new Error("Could not load thread messages.") });
      });
    return () => {
      cancelled = true;
    };
  }, [error, hydrate, missing, onLoaded, threadId]);

  return { error, retry: useCallback(() => setFailure(undefined), []) };
}

export type ThreadMessagesState = ReturnType<typeof useThreadMessages>;
export type EarlierMessages = ThreadMessagesState["earlier"] & { waiting?: boolean };

export function useThreadMessages(
  threadId: string,
  enabled: boolean,
  { showCached, wholeHistory = false }: { showCached: boolean; wholeHistory?: boolean },
) {
  const latestTurn = useQuery(api.messages.listLatestTurn, enabled ? { threadId } : "skip");
  const started = latestTurn !== undefined && latestTurn.length > 0;
  const { results, status, loadMore } = usePaginatedQuery(
    api.messages.pageEarlierTurns,
    started ? { threadId } : "skip",
    { initialNumItems: EARLIER_PAGE_MESSAGES },
  );
  const earlierTurns = useMemo(() => [...results].reverse(), [results]);
  const streamingReplyId = useSyncExternalStore(subscribeStreamingReplies, () => streamingReplies.get(threadId), () => undefined);

  const [loadedParts, setLoadedParts] = useState<PartsCache>({});
  const addParts = useCallback((parts: HydratedParts) => {
    if (parts.length === 0) return;
    setLoadedParts((current) => ({
      ...current,
      ...Object.fromEntries(parts.map((result) => [pieceCacheKey(result), result.parts])),
    }));
  }, []);
  const partsByKey = useMemo(() => {
    const view: PartsCache = { ...loadedParts };
    for (const message of [...earlierTurns, ...(latestTurn ?? EMPTY_STORED_MESSAGES)]) {
      for (const key of pieceKeysOf(message)) {
        const parts = view[key] ?? cachedParts[key];
        if (parts) view[key] = parts;
      }
    }
    return view;
  }, [earlierTurns, latestTurn, loadedParts]);

  const missingLatest = useMemo(
    () => missingAssistantPieces(hydratedRows(latestTurn ?? EMPTY_STORED_MESSAGES, streamingReplyId), partsByKey),
    [latestTurn, partsByKey, streamingReplyId],
  );
  const missingEarlier = useMemo(() => missingAssistantPieces(earlierTurns, partsByKey), [earlierTurns, partsByKey]);
  const latestPieces = useAssistantPieces(threadId, missingLatest, addParts);
  const earlierPieces = useAssistantPieces(threadId, missingEarlier, addParts);

  const liveRows = useMemo(() => {
    if (latestTurn === undefined) return undefined;
    const latestRows = withStoredParts(latestTurn, partsByKey, streamingReplyId);
    return latestRows && [...readySuffix(earlierTurns, partsByKey), ...latestRows];
  }, [earlierTurns, latestTurn, partsByKey, streamingReplyId]);
  const reachesStart = latestTurn !== undefined && (!started || status === "Exhausted") && missingEarlier.length === 0;

  const [shown, setShown] = useState<{ threadId: string; rows: StoredMessageRow[] }>();
  const known = shown?.threadId === threadId ? shown.rows : showCached ? cachedMessages.get(threadId) : undefined;
  const { rows, connected } = useMemo(
    () => liveRows
      ? joinMessageWindows(known ?? EMPTY_STORED_MESSAGES, liveRows, reachesStart)
      : { rows: known, connected: true },
    [known, liveRows, reachesStart],
  );
  const settled = connected ? rows : known;
  if (liveRows && settled && shown?.rows !== settled) setShown({ threadId, rows: settled });
  useEffect(() => {
    if (liveRows && rows && connected) rememberMessages(threadId, rows);
  }, [connected, liveRows, rows, threadId]);
  const initialMessages = useMemo(() => rows?.map(toUIMessage), [rows]);

  useEffect(() => {
    if (status === "CanLoadMore" && (wholeHistory || !connected)) loadMore(WHOLE_HISTORY_PAGE_MESSAGES);
  }, [connected, loadMore, status, wholeHistory]);

  const more = started && !reachesStart;
  const opened = initialMessages !== undefined && latestTurn !== undefined && connected
    && (reachesStart || initialMessages.length > latestTurn.length);
  const failed = earlierPieces.error !== null;
  const loading = more && !failed && (status === "LoadingMore" || missingEarlier.length > 0);
  const retryEarlier = earlierPieces.retry;
  const load = useCallback(() => {
    if (failed) retryEarlier();
    else if (!loading) loadMore(EARLIER_PAGE_MESSAGES);
  }, [failed, loadMore, loading, retryEarlier]);
  const earlier = useMemo(() => ({ more, loading, failed, load }), [failed, load, loading, more]);

  const lastRow = latestTurn?.at(-1);
  const lastReplyPersisted = latestTurn === undefined
    ? undefined
    : lastRow?.role === "assistant" && (lastRow.parts.length > 0 || assistantPieces(lastRow).length > 0);

  return { latestTurn, initialMessages, opened, earlier, lastReplyPersisted, messageLoadError: latestPieces.error };
}
