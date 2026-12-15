import type { PaginationOptions } from "convex/server";
import { Effect } from "effect";

import type { Doc } from "../_generated/dataModel";
import { findOwnedThread } from "./auth";
import { dbRead } from "./functions";
import { crewOf } from "./pilot";

export const SIDEBAR_SEARCH_LIMIT = 50;
export const MAX_TAB_THREADS = 50;
const SEARCH_SCAN_LIMIT = 2 * SIDEBAR_SEARCH_LIMIT;

export const isTopLevelThread = (thread: Pick<Doc<"threads">, "parentThreadId" | "subagent">) =>
  !thread.parentThreadId && !thread.subagent;

export const liveSidebarThreads = Effect.fnUntraced(function* (authorId: string, settledBefore: number) {
  const [recent, snoozed, keptActive, pilots] = yield* Effect.all([
    dbRead((db) => db
      .query("threads")
      .withIndex("by_author_top_level_updated", (q) => q
        .eq("authorId", authorId)
        .eq("parentThreadId", undefined)
        .eq("subagent.parentThreadId", undefined)
        .gte("updatedAt", settledBefore))
      .order("desc")
      .collect()),
    dbRead((db) => db
      .query("threads")
      .withIndex("by_author_snoozed", (q) => q.eq("authorId", authorId).gte("snoozedUntil", settledBefore))
      .collect()),
    dbRead((db) => db
      .query("threads")
      .withIndex("by_author_settled_override", (q) => q.eq("authorId", authorId).eq("settledOverride", "active"))
      .collect()),
    dbRead((db) => db
      .query("threads")
      .withIndex("by_author_pilot", (q) => q.eq("authorId", authorId).gte("pilot.face", ""))
      .collect()),
  ], { concurrency: "unbounded" });
  const crews = yield* Effect.forEach(pilots, crewOf, { concurrency: "unbounded" });
  const threads = new Map<string, Doc<"threads">>();
  for (const thread of [...recent, ...snoozed, ...keptActive, ...pilots, ...crews.flat()]) {
    if (isTopLevelThread(thread)) threads.set(thread.threadId, thread);
  }
  return [...threads.values()].sort((left, right) => right.updatedAt - left.updatedAt);
});

export const settledSidebarThreads = (authorId: string, settledBefore: number, paginationOpts: PaginationOptions) =>
  dbRead((db) => db
    .query("threads")
    .withIndex("by_author_top_level_updated", (q) => q
      .eq("authorId", authorId)
      .eq("parentThreadId", undefined)
      .eq("subagent.parentThreadId", undefined)
      .lt("updatedAt", settledBefore))
    .order("desc")
    .paginate(paginationOpts));

export const searchSidebarThreads = Effect.fnUntraced(function* (authorId: string, search: string) {
  const threads = yield* dbRead((db) => db
    .query("threads")
    .withSearchIndex("search_title", (q) => q.search("title", search).eq("authorId", authorId))
    .take(SEARCH_SCAN_LIMIT));
  return threads.filter(isTopLevelThread).slice(0, SIDEBAR_SEARCH_LIMIT);
});

export const tabThreads = Effect.fnUntraced(function* (authorId: string, threadIds: readonly string[]) {
  const threads = yield* Effect.forEach(
    [...new Set(threadIds)].slice(0, MAX_TAB_THREADS),
    (threadId) => findOwnedThread(threadId, authorId),
    { concurrency: "unbounded" },
  );
  return threads.filter((thread): thread is Doc<"threads"> => thread !== null && isTopLevelThread(thread));
});
