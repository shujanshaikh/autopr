import type { PaginationResult } from "convex/server";
import { describe, expect, it } from "vite-plus/test";

import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import {
  earlierTurnsCost,
  listAssistantPieceMessagesForHydrationInternal,
  listEarlierTurns,
  listLatestTurn,
  pageEarlierTurns,
} from "./messages";

const message = (messageId: string, role: "user" | "assistant", createdAt: number, authorId = "owner") => ({
  threadId: "thread-1",
  projectId: "project-1",
  authorId,
  messageId,
  role,
  parts: [{ type: "text", text: messageId }],
  createdAt,
  updatedAt: createdAt,
});

function context(subject: string) {
  const { db } = fakeDb({
    projects: [{ projectId: "project-1", authorId: "owner" }],
    threads: [{ threadId: "thread-1", projectId: "project-1", authorId: "owner" }],
    messages: [
      message("u1", "user", 1),
      message("a1", "assistant", 1),
      message("u2", "user", 2),
      message("a2", "assistant", 2),
    ],
  });
  return { db, auth: { getUserIdentity: async () => ({ subject }) } };
}

const ids = (rows: unknown) => (rows as Array<{ messageId: string }>).map((row) => row.messageId);

describe("thread message turns", () => {
  it("splits the running turn from the turns before it", async () => {
    const ctx = context("owner");
    expect(ids(await handlerOf(listEarlierTurns)(ctx, { threadId: "thread-1" }))).toEqual(["u1", "a1"]);
    expect(ids(await handlerOf(listLatestTurn)(ctx, { threadId: "thread-1" }))).toEqual(["u2", "a2"]);
  });

  it("shows another user nothing", async () => {
    const ctx = context("stranger");
    expect(await handlerOf(listEarlierTurns)(ctx, { threadId: "thread-1" })).toEqual([]);
    expect(await handlerOf(listLatestTurn)(ctx, { threadId: "thread-1" })).toEqual([]);
    expect(await handlerOf(pageEarlierTurns)(ctx, { threadId: "thread-1", paginationOpts: { numItems: 10, cursor: null } }))
      .toEqual({ page: [], isDone: true, continueCursor: "" });
    expect(await handlerOf(earlierTurnsCost)(ctx, { threadId: "thread-1" }))
      .toEqual({ total: 0, pricedTurns: 0, unpricedTurns: 0 });
  });

  it("pages the turns before the latest one, newest first", async () => {
    const ctx = context("owner");
    const page = async (cursor: string | null) =>
      await handlerOf(pageEarlierTurns)(ctx, { threadId: "thread-1", paginationOpts: { numItems: 1, cursor } }) as PaginationResult<unknown>;
    const first = await page(null);
    expect(ids(first.page)).toEqual(["a1"]);
    expect(first.isDone).toBe(false);
    const second = await page(first.continueCursor);
    expect(ids(second.page)).toEqual(["u1"]);
    expect(second.isDone).toBe(true);
  });

  it("loads stored replies by id and only for their owner", async () => {
    const stored = (authorId: string) => handlerOf(listAssistantPieceMessagesForHydrationInternal)(
      context("owner"),
      { authorId, threadId: "thread-1", messageIds: ["a1", "u2", "missing"] },
    );
    expect(ids(await stored("owner"))).toEqual(["a1"]);
    expect(await stored("stranger")).toBeNull();
  });
});

describe("message rows", () => {
  it("sends clients only the message fields they render", async () => {
    const { db } = fakeDb({
      projects: [{ projectId: "project-1", authorId: "owner" }],
      threads: [{ threadId: "thread-1", projectId: "project-1", authorId: "owner" }],
      messages: [{
        ...message("assistant-1", "assistant", 1),
        parts: [{ type: "text", text: "Done." }],
        partsPieces: ["a".repeat(64)],
        partsOpenPiece: "b".repeat(64),
        agentPersistenceTokenHash: "e".repeat(64),
        metadata: { usage: { inputTokens: 1 } },
        updatedAt: 2,
      }],
    });
    const rows = await handlerOf(listLatestTurn)({ db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } }, { threadId: "thread-1" });

    expect(rows).toEqual([{
      messageId: "assistant-1",
      role: "assistant",
      parts: [{ type: "text", text: "Done." }],
      partsPieces: ["a".repeat(64)],
      partsOpenPiece: "b".repeat(64),
      metadata: { usage: { inputTokens: 1 } },
      createdAt: 1,
      updatedAt: 2,
    }]);
  });
});
