import type { UIMessage } from "ai";
import type { PaginationResult } from "convex/server";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("./lib/r2", async (importOriginal) => {
  const { Effect } = await import("effect");
  return {
    ...await importOriginal<typeof import("./lib/r2")>(),
    cacheableR2Url: (key: string) => Effect.succeed(`https://r2.signed/${key}`),
  };
});

import { hashAgentPersistenceToken, sha256Hex } from "./lib/agentPersistence";
import { fakeActionCtx } from "./lib/effect.test-helper";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { r2 } from "./lib/r2";
import {
  createTurn,
  earlierTurnsCost,
  getOwnedR2UrlsInternal,
  hydrateAssistantParts,
  listAssistantPieceMessagesForHydrationInternal,
  listEarlierTurns,
  listLatestTurn,
  listRecentInternal,
  listThreadForAgentInternal,
  listThreadFromAgent,
  pageEarlierTurns,
  replayWithinBudget,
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
      { ...message("a1", "assistant", 1), metadata: { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cost: { total: 3 } } } },
      message("u2", "user", 2),
      message("a2", "assistant", 2),
    ],
  });
  return { db, auth: { getUserIdentity: async () => ({ subject }) } };
}

const ids = (rows: unknown) => (rows as Array<{ messageId: string }>).map((row) => row.messageId);

describe("thread message turns", () => {
  it("only replays the original grant while its reservation is live", async () => {
    const ctx = context("owner");
    const reserve = (assistantMessageId: string, agentPersistenceTokenHash: string) => handlerOf(createTurn)(ctx, {
      projectId: "project-1", threadId: "thread-1", userMessage: { messageId: "same", parts: [] },
      assistantMessageId, agentPersistenceTokenHash,
    });
    const duplicate = { code: "AGENT_TURN_EXISTS", assistantMessageId: "a" };
    expect(await reserve("a", "grant-a")).toBe("a");
    await expect(reserve("b", "grant-b")).rejects.toHaveProperty("data", duplicate);
    await expect(reserve("a", "grant-b")).rejects.toHaveProperty("data", duplicate);
    expect(await reserve("a", "grant-a")).toBe("a");

    const thread = await ctx.db.query("threads").first();
    await ctx.db.patch(thread!._id, { run: { status: "queued", assistantMessageId: "a", expiresAt: 0 } });
    await expect(reserve("a", "grant-a")).rejects.toHaveProperty("data", duplicate);
  });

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
    for (const since of [0, 1, -Infinity]) {
      expect(await handlerOf(earlierTurnsCost)(ctx, { threadId: "thread-1", since }))
        .toEqual({ total: 0, pricedTurns: 0, unpricedTurns: 0 });
    }
  });

  it("counts earlier turns without reading the thread when the client knows its creation time", async () => {
    const { db, auth } = context("owner");
    const tables = new Set<string>();
    const ctx = { auth, db: { ...db, query: (table: string) => { tables.add(table); return db.query(table); } } };
    expect(await handlerOf(earlierTurnsCost)(ctx, { threadId: "thread-1", since: 1 }))
      .toEqual({ total: 3, pricedTurns: 1, unpricedTurns: 0 });
    expect([...tables]).toEqual(["purges", "messages"]);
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

  it("reads only the latest messages, oldest first, and only for their owner", async () => {
    const recent = (authorId: string, limit: number) =>
      handlerOf(listRecentInternal)(context("owner"), { authorId, threadId: "thread-1", limit });
    expect(ids(await recent("owner", 3))).toEqual(["a1", "u2", "a2"]);
    expect(ids(await recent("owner", 0))).toEqual(["a2"]);
    expect(await recent("stranger", 3)).toEqual([]);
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

describe("the history an agent's turn starts from", () => {
  const call = { type: "tool-bash", toolCallId: "c1", state: "output-available", input: { command: "ls" }, output: { ok: true, text: "x".repeat(1_000) } } as const;
  const parts = [{ type: "step-start" }, { type: "reasoning", text: "hm" }, call, { type: "text", text: "Done." }] as UIMessage["parts"];

  it("keeps tool calls whole while they fit, and only what was said once they do not", () => {
    const [left, whole] = replayWithinBudget(2_000, parts);
    expect(whole).toEqual([{ type: "step-start" }, call, { type: "text", text: "Done." }]);
    expect(left).toBeLessThan(1_000);
    expect(replayWithinBudget(left, parts)).toEqual([0, [{ type: "step-start" }, { type: "text", text: "Done." }]]);
  });

  it("keeps a summary, and little from before it", () => {
    const summary = { type: "data-compaction", data: { summary: "Fixed it." } } as const;
    expect(replayWithinBudget(0, [call, summary])).toEqual([0, [summary]]);
    expect(replayWithinBudget(4_000_000, [call, summary])).toEqual([400_000, [call, summary]]);
  });
});

describe("stripping non-UI provider metadata on browser hydration", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const storedParts: UIMessage["parts"] = [
    { type: "step-start" },
    {
      type: "reasoning",
      text: "Inspecting code.",
      state: "done",
      providerMetadata: {
        anthropic: { signature: "EqoBCkYIAxgCKkA_sig" },
        openai: { itemId: "rs_1", reasoningEncryptedContent: "gAAAAAB_encrypted" },
      },
    },
    {
      type: "tool-apply_patch",
      toolCallId: "call_1",
      state: "output-available",
      input: { callId: "call_1", operation: { type: "delete_file", path: "a.ts" } },
      callProviderMetadata: { openai: { itemId: "apc_1" } },
      output: { status: "completed", output: "Deleted a.ts." },
    } as UIMessage["parts"][number],
    {
      type: "text",
      text: "Patched it.",
      state: "done",
      providerMetadata: { openai: { itemId: "msg_1", phase: "commentary" } },
    },
    {
      type: "file",
      filename: "shot.png",
      mediaType: "image/png",
      url: "https://r2.old/shot.png",
      providerMetadata: { autopr: { r2Key: "uploads/shot.png", size: 256 }, openai: { fileId: "f1" } },
    },
  ];

  const expectedClientParts: UIMessage["parts"] = [
    { type: "step-start" },
    { type: "reasoning", text: "Inspecting code.", state: "done" },
    {
      type: "tool-apply_patch",
      toolCallId: "call_1",
      state: "output-available",
      input: { callId: "call_1", operation: { type: "delete_file", path: "a.ts" } },
      output: { status: "completed", output: "Deleted a.ts." },
    } as UIMessage["parts"][number],
    { type: "text", text: "Patched it.", state: "done" },
    {
      type: "file",
      filename: "shot.png",
      mediaType: "image/png",
      url: "https://r2.signed/uploads/shot.png",
      providerMetadata: { autopr: { r2Key: "uploads/shot.png", size: 256 } },
    },
  ];

  it("strips non-UI provider metadata from inline messages returned by browser queries while keeping file autopr metadata", async () => {
    const { db } = fakeDb({
      projects: [{ projectId: "project-1", authorId: "owner" }],
      threads: [{ threadId: "thread-1", projectId: "project-1", authorId: "owner" }],
      uploadedImages: [{ key: "uploads/shot.png", authorId: "owner" }],
      messages: [
        { ...message("u1", "user", 1), parts: [{ type: "text", text: "Hi" }] },
        { ...message("a1", "assistant", 1), parts: storedParts },
        { ...message("u2", "user", 2), parts: [{ type: "text", text: "Next" }] },
        { ...message("a2", "assistant", 2), parts: storedParts },
      ],
    });
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };

    const earlier = await handlerOf(listEarlierTurns)(ctx, { threadId: "thread-1" }) as Array<{ messageId: string; parts: UIMessage["parts"] }>;
    const paged = await handlerOf(pageEarlierTurns)(ctx, { threadId: "thread-1", paginationOpts: { numItems: 10, cursor: null } }) as PaginationResult<{ messageId: string; parts: UIMessage["parts"] }>;
    const latest = await handlerOf(listLatestTurn)(ctx, { threadId: "thread-1" }) as Array<{ messageId: string; parts: UIMessage["parts"] }>;

    expect(earlier.find((row) => row.messageId === "a1")?.parts).toEqual(expectedClientParts);
    expect(paged.page.find((row) => row.messageId === "a1")?.parts).toEqual(expectedClientParts);
    expect(latest.find((row) => row.messageId === "a2")?.parts).toEqual(expectedClientParts);
  });

  it("strips non-UI provider metadata when hydrating historical R2 pieces for browsers while keeping text openai.phase for agent replay", async () => {
    const pieceBytes = new TextEncoder().encode(JSON.stringify(storedParts));
    const pieceHash = await Effect.runPromise(sha256Hex(pieceBytes));
    const token = "agent-secret-token";
    const tokenHash = await Effect.runPromise(hashAgentPersistenceToken(token));

    vi.spyOn(r2, "getUrl").mockImplementation(async (key) => `https://r2.signed/${key}`);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(pieceBytes, { status: 200 })));

    const { db } = fakeDb({
      projects: [{ projectId: "project-1", authorId: "owner" }],
      threads: [{
        threadId: "thread-1",
        projectId: "project-1",
        authorId: "owner",
        title: "Fix",
        run: { status: "running", assistantMessageId: "a2", runId: "run-1", startedAt: 2 },
      }],
      uploadedImages: [{ key: "uploads/shot.png", authorId: "owner" }],
      messages: [
        { ...message("u1", "user", 1), parts: [{ type: "text", text: "Fix it" }] },
        { ...message("a1", "assistant", 1), parts: [], partsPieces: [pieceHash] },
        { ...message("u2", "user", 2), parts: [{ type: "text", text: "More" }] },
        { ...message("a2", "assistant", 2), parts: [], agentPersistenceTokenHash: tokenHash },
      ],
    });
    const queries: Record<string, (ctx: unknown, args: never) => unknown> = {
      "messages:listAssistantPieceMessagesForHydrationInternal": handlerOf(listAssistantPieceMessagesForHydrationInternal),
      "messages:getOwnedR2UrlsInternal": handlerOf(getOwnedR2UrlsInternal),
      "messages:listThreadForAgentInternal": handlerOf(listThreadForAgentInternal),
    };
    const actionCtx = fakeActionCtx((name, args) => queries[name]!({ db }, args as never), "owner");

    const hydratedWeb = await handlerOf(hydrateAssistantParts)(actionCtx, {
      threadId: "thread-1",
      pieces: [{ messageId: "a1", piece: pieceHash }],
      deferToolContent: true,
    });
    expect(hydratedWeb).toEqual([{
      messageId: "a1",
      piece: pieceHash,
      parts: expectedClientParts,
      unavailable: false,
    }]);

    const hydratedMobile = await handlerOf(hydrateAssistantParts)(actionCtx, {
      threadId: "thread-1",
      pieces: [{ messageId: "a1", piece: pieceHash }],
    });
    expect(hydratedMobile).toEqual([{
      messageId: "a1",
      piece: pieceHash,
      parts: expectedClientParts,
      unavailable: false,
    }]);

    const agentHistory = await handlerOf(listThreadFromAgent)(actionCtx, {
      threadId: "thread-1",
      assistantMessageId: "a2",
      persistenceToken: token,
      limit: 10,
      replay: true,
    }) as { messages: Array<{ messageId: string; parts: UIMessage["parts"] }> } | null;
    const replayedAssistant = agentHistory?.messages.find((row) => row.messageId === "a1");
    expect(replayedAssistant?.parts).toContainEqual({
      type: "text",
      text: "Patched it.",
      state: "done",
      providerMetadata: { openai: { itemId: "msg_1", phase: "commentary" } },
    });
    expect(replayedAssistant?.parts.some((part) => part.type === "reasoning")).toBe(false);
  });
});
