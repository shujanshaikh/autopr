import { describe, expect, it } from "vite-plus/test";

import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { listEarlierTurns, listLatestTurn } from "./messages";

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
  });
});
