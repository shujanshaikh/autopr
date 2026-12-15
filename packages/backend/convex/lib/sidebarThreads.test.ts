import { describe, expect, it } from "vite-plus/test";

import { listForSidebar, listForTabs, listSettledForSidebar, searchForSidebar } from "../threads";
import { fakeDb, handlerOf } from "./fakeDb.test-helper";

const CUTOFF = 1_000;

const thread = (threadId: string, updatedAt: number, fields: Record<string, unknown> = {}) => ({
  threadId,
  projectId: "project-1",
  authorId: "owner",
  title: `Thread ${threadId}`,
  createdAt: updatedAt,
  updatedAt,
  ...fields,
});

function context() {
  const { db } = fakeDb({
    threads: [
      thread("old-1", 100),
      thread("old-2", 200, { title: "Fix flaky login test" }),
      thread("old-snoozed", 300, { snoozedUntil: CUTOFF + 50 }),
      thread("old-kept", 400, { settledOverride: "active" }),
      thread("old-pilot", 500, { pilot: { face: "fox", automaticTurns: 0 } }),
      thread("old-crew", 600, { pilotThreadId: "old-pilot" }),
      thread("old-side", 700, { parentThreadId: "old-1", title: "Fix flaky login side" }),
      thread("old-subagent", 800, { subagent: { parentThreadId: "old-1", path: "1", prompt: "x".repeat(4_000) } }),
      thread("recent-1", CUTOFF),
      thread("recent-2", CUTOFF + 100),
      thread("recent-subagent", CUTOFF + 200, { subagent: { parentThreadId: "recent-1", path: "1", prompt: "x" } }),
      thread("someone-else", CUTOFF + 300, { authorId: "other" }),
    ],
  });
  return { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };
}

type Page = { page: unknown; isDone: boolean; continueCursor: string };

const ids = (rows: unknown) => (rows as ReadonlyArray<{ threadId: string }>).map((row) => row.threadId);

describe("sidebar thread queries", () => {
  it("loads recent threads plus the older ones the sidebar still shows outside Settled", async () => {
    const rows = await handlerOf(listForSidebar)(context(), { settledBefore: CUTOFF });
    expect(ids(rows)).toEqual(["recent-2", "recent-1", "old-crew", "old-pilot", "old-kept", "old-snoozed"]);
  });

  it("pages older top-level threads newest first, so live rows and pages together hold every thread", async () => {
    const ctx = context();
    const first = await handlerOf(listSettledForSidebar)(ctx, {
      settledBefore: CUTOFF,
      paginationOpts: { numItems: 4, cursor: null },
    }) as Page;
    expect(ids(first.page)).toEqual(["old-crew", "old-pilot", "old-kept", "old-snoozed"]);
    expect(first.isDone).toBe(false);
    const second = await handlerOf(listSettledForSidebar)(ctx, {
      settledBefore: CUTOFF,
      paginationOpts: { numItems: 4, cursor: first.continueCursor },
    }) as Page;
    expect(ids(second.page)).toEqual(["old-2", "old-1"]);
    expect(second.isDone).toBe(true);
  });

  it("finds older threads by title without returning side threads or other users' threads", async () => {
    const rows = await handlerOf(searchForSidebar)(context(), { search: "  flaky log " });
    expect(ids(rows)).toEqual(["old-2"]);
    expect(await handlerOf(searchForSidebar)(context(), { search: "  " })).toEqual([]);
  });

  it("loads open tabs by id, dropping missing, foreign, and side threads", async () => {
    const rows = await handlerOf(listForTabs)(context(), {
      threadIds: ["old-1", "missing", "someone-else", "old-side", "recent-2", "old-1"],
    });
    expect(ids(rows)).toEqual(["old-1", "recent-2"]);
  });
});
