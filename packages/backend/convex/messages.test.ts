import { it as effectIt } from "@effect/vitest";
import type { UIMessage } from "ai";
import type { PaginationResult } from "convex/server";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { Doc } from "./_generated/dataModel";
import { sha256Hex } from "./lib/agentPersistence";
import { assistantPieceObjectKey } from "./lib/assistantPieces";
import { fakeHttpClient } from "./lib/effect.test-helper";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { R2Storage } from "./lib/r2";
import {
  earlierTurnsCost,
  listAssistantPieceMessagesForHydrationInternal,
  listEarlierTurns,
  listLatestTurn,
  listRecentInternal,
  pageEarlierTurns,
  readMessageToolContent,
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

describe("readMessageToolContent", () => {
  const toolPart = (toolCallId: string, text: string) =>
    ({ type: "tool-bash", toolCallId, state: "output-available", input: { command: "pnpm test" }, output: { ok: true, text } });

  const makePiece = (parts: unknown[]) => Effect.gen(function* () {
    const bytes = new TextEncoder().encode(JSON.stringify(parts));
    const hash = yield* sha256Hex(bytes);
    return { hash, bytes };
  });

  const storageLayers = (blobs: ReadonlyMap<string, Uint8Array>, fetched: string[]) => Layer.mergeAll(
    Layer.succeed(R2Storage, R2Storage.of({
      url: (key) => Effect.succeed(`https://r2.test/${key}`),
      store: () => Effect.void,
      delete: () => Effect.void,
    })),
    fakeHttpClient((url) => {
      const key = url.pathname.slice(1);
      fetched.push(key);
      const body = blobs.get(key);
      return body
        ? new Response(new Uint8Array(body), { status: 200 })
        : new Response("not found", { status: 404 });
    }),
  );

  effectIt.effect("loads inline tool output without fetching R2 pieces when piece is omitted", () => Effect.gen(function* () {
    const fetched: string[] = [];
    const doc = {
      ...message("a1", "assistant", 1),
      parts: [toolPart("call-inline", "inline output")],
      partsPieces: ["piece-old"],
    } as unknown as Doc<"messages">;

    const result = yield* readMessageToolContent(doc, "call-inline").pipe(
      Effect.provide(storageLayers(new Map(), fetched)),
    );

    expect(result).toBe("inline output");
    expect(fetched).toEqual([]);
  }));

  effectIt.effect("searches R2 pieces newest-first when piece is omitted, skips rotated missing blobs, and returns null if unsaved", () => Effect.gen(function* () {
    const fetched: string[] = [];
    const first = yield* makePiece([toolPart("call-1", "first output")]);
    const second = yield* makePiece([toolPart("call-2", "second output")]);
    const doc = {
      ...message("a1", "assistant", 1),
      parts: [],
      partsPieces: [first.hash, second.hash],
      partsOpenPiece: "rotated-open-piece",
    } as unknown as Doc<"messages">;
    const blobs = new Map<string, Uint8Array>([
      [assistantPieceObjectKey(doc, first.hash), first.bytes],
      [assistantPieceObjectKey(doc, second.hash), second.bytes],
    ]);
    const layers = storageLayers(blobs, fetched);

    expect(yield* readMessageToolContent(doc, "call-2").pipe(Effect.provide(layers))).toBe("second output");
    expect(fetched).toEqual([
      assistantPieceObjectKey(doc, "rotated-open-piece"),
      assistantPieceObjectKey(doc, second.hash),
    ]);

    fetched.length = 0;
    expect(yield* readMessageToolContent(doc, "call-1", first.hash).pipe(Effect.provide(layers))).toBe("first output");
    expect(fetched).toEqual([assistantPieceObjectKey(doc, first.hash)]);

    fetched.length = 0;
    expect(yield* readMessageToolContent(doc, "call-1", "stale-open-piece").pipe(Effect.provide(layers))).toBe("first output");

    expect(yield* readMessageToolContent(doc, "call-unsaved").pipe(Effect.provide(layers))).toBeNull();
  }));
});
