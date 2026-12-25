import type { UIMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";

import {
  ASSISTANT_PARTS_INLINE_MAX_BYTES,
  ASSISTANT_PIECE_MIN_BYTES,
  MAX_TOOL_INDEX_BYTES,
  planAssistantSave,
  toolCallHash,
} from "./lib/assistantPieces";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { patchAssistantInternal } from "./messages";

type Parts = UIMessage["parts"];

const done = (bytes: number) => ({ type: "text", text: "x".repeat(bytes), state: "done" }) as Parts[number];
const streaming = (bytes: number) => ({ type: "text", text: "y".repeat(bytes), state: "streaming" }) as Parts[number];
const decode = (bytes: Uint8Array | undefined) => bytes && JSON.parse(new TextDecoder().decode(bytes)) as Parts;

describe("planning an assistant save", () => {
  it("keeps a small reply inline", () => {
    const parts = [{ type: "step-start" }, done(100), streaming(100)] as Parts;
    expect(planAssistantSave(parts, false)).toEqual({ flushed: 0, inline: parts });
  });

  it("moves the finished parts of a large reply into a piece and keeps the unfinished tail inline", () => {
    const parts = [done(ASSISTANT_PARTS_INLINE_MAX_BYTES), { type: "step-start" }, streaming(100)] as Parts;
    const plan = planAssistantSave(parts, false);

    expect(plan.flushed).toBe(1);
    expect(decode(plan.piece)).toEqual([parts[0]]);
    expect(plan.inline).toEqual(parts.slice(1));
    expect(plan.open).toBeUndefined();
  });

  it("adds a piece to a stored reply once its finished parts are big enough", () => {
    expect(planAssistantSave([done(100), streaming(100)] as Parts, true).flushed).toBe(0);
    expect(planAssistantSave([done(ASSISTANT_PIECE_MIN_BYTES), streaming(100)] as Parts, true).flushed).toBe(1);
  });

  it("stores an unfinished tail too big for the document as an open piece", () => {
    const parts = [done(100), streaming(ASSISTANT_PARTS_INLINE_MAX_BYTES)] as Parts;
    const plan = planAssistantSave(parts, true);

    expect(plan.flushed).toBe(0);
    expect(decode(plan.open)).toEqual(parts);
    expect(plan.inline).toEqual([]);
  });

  it("indexes outputs on their own side of the sealed and open piece boundary", () => {
    const tool = (toolCallId: string) => ({
      type: "tool-read", toolCallId, state: "output-available", input: {}, output: { ok: true, text: "result" },
    } as const);
    const plan = planAssistantSave([
      tool("sealed"), done(ASSISTANT_PIECE_MIN_BYTES), streaming(ASSISTANT_PARTS_INLINE_MAX_BYTES), tool("open"),
    ], true);

    expect(plan.pieceToolCallHashes).toEqual([toolCallHash("sealed")]);
    expect(plan.openToolCallHashes).toEqual([toolCallHash("open")]);
  });
});

describe("saving an assistant reply", () => {
  const owner = { authorId: "author-1", projectId: "project-1" };
  const key = (piece: string) => `assistant-message-parts/author-1/thread-1/assistant-1/${piece}.json`;
  const save = { authorId: "author-1", threadId: "thread-1", assistantMessageId: "assistant-1" };

  function seeded(assistant: Record<string, unknown>) {
    const { db, rows } = fakeDb({
      projects: [{ ...owner }],
      threads: [{ ...owner, threadId: "thread-1" }],
      messages: [{ ...owner, threadId: "thread-1", messageId: "assistant-1", role: "assistant", parts: [], ...assistant }],
    });
    return { ctx: { db }, message: () => rows("messages")[0]! };
  }

  it("appends a piece to the stored ones and drops the old open piece", async () => {
    const { ctx, message } = seeded({ partsPieces: ["a"], partsOpenPiece: "open", partsToolCallHashes: [[1], [2]] });

    const result = await handlerOf(patchAssistantInternal)(ctx, { ...save, base: ["a"], piece: "b", pieceToolCallHashes: [3], parts: [done(1)] });

    expect(result).toEqual({ status: "saved", pieces: ["a", "b"], removedKeys: [key("open")] });
    expect(message()).toMatchObject({ partsPieces: ["a", "b"], partsOpenPiece: undefined, parts: [done(1)] });
    expect(message().partsToolCallHashes).toEqual([[1], [3]]);
  });

  it("leaves legacy pieces unindexed and drops an oversized index without losing pieces", async () => {
    const { ctx, message } = seeded({ partsPieces: ["a"] });
    const patch = handlerOf(patchAssistantInternal);
    await patch(ctx, { ...save, base: ["a"], piece: "b", pieceToolCallHashes: [1], parts: [] });
    expect(message().partsToolCallHashes).toEqual([null, [1]]);

    const half = Array.from({ length: MAX_TOOL_INDEX_BYTES / 16 }, (_, i) => i);
    await patch(ctx, { ...save, base: ["a", "b"], piece: "c", pieceToolCallHashes: half, parts: [] });
    expect(message().partsToolCallHashes).toEqual([null, [1], half]);

    await patch(ctx, { ...save, base: ["a", "b", "c"], piece: "d", pieceToolCallHashes: half, parts: [] });
    expect(message()).toMatchObject({ partsPieces: ["a", "b", "c", "d"], partsToolCallHashes: undefined });

    await patch(ctx, { ...save, base: ["a", "b", "c", "d"], piece: "e", pieceToolCallHashes: [2], parts: [] });
    expect(message().partsToolCallHashes).toEqual([null, null, null, null, [2]]);
  });

  it("stores no index when a reply has more pieces than one array can hold", async () => {
    const pieces = Array.from({ length: 8192 }, (_, i) => `piece-${i}`);
    const { ctx, message } = seeded({ partsPieces: pieces });

    const result = await handlerOf(patchAssistantInternal)(ctx, { ...save, base: pieces, openPiece: "open", openToolCallHashes: [1], parts: [] });

    expect(result).toMatchObject({ status: "saved" });
    expect(message()).toMatchObject({ partsOpenPiece: "open", partsToolCallHashes: undefined });
  });

  it("keeps every piece indexed through a 400-step turn with three outputs in each step", async () => {
    const { ctx, message } = seeded({});
    const patch = handlerOf(patchAssistantInternal);
    const hashes = Array.from({ length: 400 }, (_, step) => [step * 3, step * 3 + 1, step * 3 + 2].map((call) => toolCallHash(`call-${call}`)));
    const pieces: string[] = [];
    for (const [step, pieceToolCallHashes] of hashes.entries()) {
      await patch(ctx, { ...save, base: [...pieces], piece: `piece-${step}`, pieceToolCallHashes, parts: [] });
      pieces.push(`piece-${step}`);
    }

    expect(message()).toMatchObject({ partsPieces: pieces, partsToolCallHashes: hashes });
  });

  it("refuses a save built on pieces the reply no longer has", async () => {
    const { ctx, message } = seeded({ partsPieces: ["a", "b"] });

    expect(await handlerOf(patchAssistantInternal)(ctx, { ...save, base: ["a"], parts: [] })).toEqual({ status: "conflict" });
    expect(message()).toMatchObject({ partsPieces: ["a", "b"] });
  });

  it("replaces every stored piece when the worker sends the whole reply", async () => {
    const { ctx, message } = seeded({ partsPieces: ["a", "b"], partsOpenPiece: "open", partsToolCallHashes: [[1], [2], [3]] });

    const result = await handlerOf(patchAssistantInternal)(ctx, { ...save, base: [], piece: "c", pieceToolCallHashes: [], parts: [] });

    expect(result).toEqual({ status: "saved", pieces: ["c"], removedKeys: [key("a"), key("b"), key("open")] });
    expect(message()).toMatchObject({ partsPieces: ["c"], partsOpenPiece: undefined, partsToolCallHashes: [[]] });
  });

  describe("from a worker with a token", () => {
    const agentSave = { ...save, agentPersistenceTokenHash: "token-hash", base: [], parts: [done(1)] };
    const worker = (assistant: Record<string, unknown> = {}) => {
      const { ctx, message } = seeded({ agentPersistenceTokenHash: "token-hash", ...assistant });
      const reads: string[] = [];
      const query = (table: string) => { reads.push(table); return ctx.db.query(table); };
      const patch = (args: Record<string, unknown> = {}) =>
        handlerOf(patchAssistantInternal)({ db: { ...ctx.db, query } }, { ...agentSave, ...args });
      return { patch, message, reads };
    };

    it("looks the reply up once", async () => {
      const { patch, message, reads } = worker();
      expect(await patch()).toMatchObject({ status: "saved" });
      expect(message().parts).toEqual([done(1)]);
      expect(reads.filter((table) => table === "messages")).toHaveLength(1);
    });

    it.each([
      ["another author", {}, { authorId: "someone-else" }, "NOT_FOUND"],
      ["another thread", {}, { threadId: "thread-2" }, "AGENT_PERSISTENCE_GRANT_INVALID"],
      ["a user's message", { role: "user" }, {}, "AGENT_PERSISTENCE_GRANT_INVALID"],
    ])("is refused for %s", async (_, assistant, args, code) => {
      const { patch, message } = worker(assistant);
      await expect(patch(args)).rejects.toMatchObject({ data: { code } });
      expect(message().parts).toEqual([]);
    });

    it("still reports a conflict", async () => {
      const { patch, message } = worker({ partsPieces: ["a", "b"] });
      expect(await patch({ base: ["a"] })).toEqual({ status: "conflict" });
      expect(message()).toMatchObject({ partsPieces: ["a", "b"], parts: [] });
    });
  });

  it.each([
    ["another author", {}, { authorId: "someone-else" }, "UNAUTHORIZED"],
    ["another thread's reply", { threadId: "thread-2" }, {}, "NOT_FOUND"],
    ["another author's reply", { authorId: "someone-else" }, {}, "NOT_FOUND"],
    ["a user's message", { role: "user" }, {}, "NOT_FOUND"],
  ])("without a token is refused for %s", async (_, assistant, args, code) => {
    const { ctx, message } = seeded(assistant);
    await expect(handlerOf(patchAssistantInternal)(ctx, { ...save, base: [], parts: [done(1)], ...args }))
      .rejects.toMatchObject({ data: { code } });
    expect(message().parts).toEqual([]);
  });
});
