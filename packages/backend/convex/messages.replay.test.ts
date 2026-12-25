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
const row = (messageId: string, role: UIMessage["role"], ...parts: UIMessage["parts"]) => ({ messageId, role, parts });

async function load(messages: ReturnType<typeof row>[], replay = true) {
  const ctx = {
    runQuery: async () => ({ authorId: "owner", threadId: "t", title: "Title", older: false, messages }),
  };
  const args = { threadId: "t", assistantMessageId: "current", persistenceToken: "token", limit: 50, replay };
  const found = await handlerOf(listThreadFromAgent)(ctx, args) as FunctionReturnType<typeof api.messages.listThreadFromAgent>;
  return found?.messages ?? [];
}

const conversation = (rows: ReturnType<typeof row>[]) => buildConversation({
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
