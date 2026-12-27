import { createHash } from "node:crypto";

import { buildConversation } from "@autopr/agent/conversation";
import type { UIMessage } from "ai";
import type { FunctionReturnType } from "convex/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { api } from "./_generated/api";
import { handlerOf } from "./lib/fakeDb.test-helper";
import { r2 } from "./lib/r2";
import { listThreadFromAgent } from "./messages";

const text = (text: string) => ({ type: "text", text } as const);
const step = { type: "step-start" } as const;
const summary = (kept: number) => ({
  type: "data-compaction",
  data: { summary: "Fixed.", readFiles: [], modifiedFiles: [], kept, tokensBefore: 100 },
} as const);
type Row = { messageId: string; role: UIMessage["role"]; parts: UIMessage["parts"]; partsPieces?: string[] };
const row = (messageId: string, role: UIMessage["role"], ...parts: UIMessage["parts"]): Row => ({ messageId, role, parts });

async function load(messages: Row[], replay = true) {
  const ctx = {
    runQuery: async () => ({ authorId: "owner", threadId: "t", title: "Title", older: false, messages }),
  };
  const args = { threadId: "t", assistantMessageId: "current", persistenceToken: "token", limit: 50, replay };
  const found = await handlerOf(listThreadFromAgent)(ctx, args) as FunctionReturnType<typeof api.messages.listThreadFromAgent>;
  return found?.messages ?? [];
}

const conversation = (rows: Row[]) => buildConversation({
  history: rows.map(({ messageId, role, parts }) => ({ id: messageId, role, parts })),
  request: { text: "Continue." },
  partial: [],
});

describe("a reply whose stored pieces cannot be read", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const unreadable = (messageId: string) => ({ ...row(messageId, "assistant", text("tail")), authorId: "owner", threadId: "t", partsPieces: ["lost"] });

  it("fails the load when it is the reply being continued, so nothing can overwrite it", async () => {
    vi.spyOn(r2, "getUrl").mockResolvedValue("https://r2.signed/piece");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("unavailable", { status: 503 })));
    await expect(load([row("u", "user", text("Start")), unreadable("current")])).rejects.toThrow();
  });

  it("still loads the thread when it is an earlier reply", async () => {
    vi.spyOn(r2, "getUrl").mockResolvedValue("https://r2.signed/piece");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("unavailable", { status: 503 })));
    const replay = await load([row("u", "user", text("Start")), unreadable("earlier"), row("current", "assistant")]);
    expect(JSON.stringify(replay)).toContain("could not be loaded");
  });
});

describe("a thread with many stored replies", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function storage() {
    const stored = new Map<string, string>();
    const waiting: Array<{ messageId: string; answer: () => void }> = [];
    const opened: string[] = [];
    vi.spyOn(r2, "getUrl").mockImplementation(async (key) => `https://r2.signed/${key}`);
    vi.stubGlobal("fetch", vi.fn((url: string | URL) => new Promise<Response>((resolve) => {
      const [messageId, file] = String(url).split("/").slice(-2) as [string, string];
      const body = stored.get(file.replace(".json", ""));
      waiting.push({
        messageId,
        answer: () => resolve(body === undefined ? new Response("unavailable", { status: 503 }) : new Response(new ReadableStream({
          pull(controller) {
            opened.push(messageId);
            controller.enqueue(new TextEncoder().encode(body));
            controller.close();
          },
        }, { highWaterMark: 0 }))),
      });
    })));
    const reply = (messageId: string, pieces: number) => {
      const saved = Array.from({ length: pieces }, (_, index) => [step, text(`${messageId} step ${index}`)]);
      const partsPieces = saved.map((parts) => {
        const json = JSON.stringify(parts);
        const hash = createHash("sha256").update(json).digest("hex");
        stored.set(hash, json);
        return hash;
      });
      return {
        stored: { ...row(messageId, "assistant", text(`${messageId} tail`)), authorId: "owner", threadId: "t", partsPieces },
        whole: [...saved.flat(), text(`${messageId} tail`)],
      };
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    const asked = async (count: number) => {
      await vi.waitFor(() => expect(waiting.length).toBeGreaterThanOrEqual(count), { timeout: 4_000 });
      await settle();
      expect(waiting).toHaveLength(count);
      return waiting.splice(0);
    };
    return { stored, opened, reply, settle, asked };
  }

  it("asks for every reply at once and returns them whole and in order", async () => {
    const { stored, reply, asked } = storage();
    const turns = Array.from({ length: 24 }, (_, index) => ({ user: row(`u${index}`, "user", text(`Request ${index}`)), reply: reply(`a${index}`, 2) }));
    stored.delete(turns[5]!.reply.stored.partsPieces[1]!);
    const loading = load(turns.flatMap((turn) => [turn.user, turn.reply.stored]));
    (await asked(48)).reverse().forEach((request) => request.answer());
    const loaded = await loading;
    expect(loaded.map((message) => message.messageId)).toEqual(turns.flatMap((_, index) => [`u${index}`, `a${index}`]));
    for (const [index, turn] of turns.entries()) {
      const parts = loaded[2 * index + 1]!.parts;
      if (index === 5) expect(parts).toEqual([text(expect.stringContaining("could not be loaded")), text("a5 tail")]);
      else expect(parts).toEqual(turn.reply.whole);
    }
  });

  it("asks for a limited number of pieces at once, newest reply first", async () => {
    const { reply, asked } = storage();
    const replies = [reply("oldest", 1), reply("long", 250), reply("middle", 90), reply("newer", 90), reply("newest", 90)];
    const loading = load(replies.map((each) => each.stored));
    for (const [count, messageIds] of [[180, ["newest", "newer"]], [90, ["middle"]], [250, ["long"]], [1, ["oldest"]]] as const) {
      const requests = await asked(count);
      expect([...new Set(requests.map((request) => request.messageId))]).toEqual(messageIds);
      requests.forEach((request) => request.answer());
    }
    expect((await loading).map((message) => message.parts)).toEqual(replies.map((each) => each.whole));
  });

  it("does not open an older reply while a newer one is still on its way", async () => {
    const { opened, reply, settle, asked } = storage();
    const loading = load([reply("older", 3).stored, reply("newer", 1).stored]);
    const requests = await asked(4);
    const answer = (messageId: string) => requests.filter((request) => request.messageId === messageId).forEach((request) => request.answer());
    answer("older");
    await settle();
    expect(opened).toEqual([]);
    answer("newer");
    await loading;
    expect(opened).toEqual(["newer", "older", "older", "older"]);
  });
});

describe("compacted agent replay", () => {
  it("keeps whole nonempty steps across turns and leaves the transcript readable", async () => {
    const call = { type: "tool-bash", toolCallId: "c", state: "output-available", input: {}, output: "ok" } as const;
    const rows = [
      row("u1", "user", text("Old request")),
      row("a1", "assistant", step, text("Old reply"), step, call, text("Kept"), step, text(" ")),
      row("u2", "user", text("New request")),
      row("a2", "assistant", step, { type: "reasoning", text: "Thinking" }, summary(2), step, text("Done")),
    ];
    const replay = await load(rows);
    expect(replay.map((message) => message.messageId)).toEqual(["a1", "u2", "a2"]);
    expect(replay[0]?.parts).toEqual([step, call, text("Kept"), step, text(" ")]);
    expect(conversation(replay)).toEqual(conversation(rows));
    expect((await load(rows, false)).map((message) => message.messageId)).toEqual(["u1", "a1", "u2", "a2"]);
  });

  it("preserves the entire in-progress reply even when a summary supersedes its early steps", async () => {
    const current = row("current", "assistant", step, text("Before"), summary(0), step, text("After"));
    expect(await load([row("u", "user", text("Start")), current])).toEqual([current]);
  });

  it("ignores obsolete summaries and respects the tighter of two valid summaries", async () => {
    const old = row("u", "user", text("Old request"));
    const legacy = row("legacy", "assistant", { type: "data-compaction", data: { summary: "Old" } });
    expect(await load([old, legacy])).toEqual([old, legacy]);
    const reply = row("a", "assistant", text("A"), summary(0), text("B"), summary(4));
    const replay = await load([old, reply]);
    expect(replay).toEqual([row("a", "assistant", summary(0), text("B"), summary(4))]);
    expect(conversation(replay)).toEqual(conversation([old, reply]));
  });
});
