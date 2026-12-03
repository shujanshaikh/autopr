import { readFileSync } from "node:fs";

import { readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { describe, expect, it } from "vite-plus/test";

import {
  harnessChunks,
  harnessMessageParts,
  HarnessTurn,
  parseHarnessLine,
  type EmittedParts,
  type HarnessLine,
} from "./events";

const fixture = (name: string): HarnessLine[] =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line): HarnessLine[] => {
      const parsed = parseHarnessLine(JSON.parse(line));
      return parsed ? [parsed] : [];
    });

function fold(lines: readonly HarnessLine[]) {
  const turn = new HarnessTurn();
  for (const line of lines) turn.apply(line);
  return turn;
}

async function clientMessage(chunks: UIMessageChunk[]) {
  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of [{ type: "start", messageId: "assistant-1" } as const, ...chunks, { type: "finish" } as const]) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  let message: UIMessage | undefined;
  for await (const next of readUIMessageStream({ stream })) message = next;
  return message;
}

function streamChunks(lines: readonly HarnessLine[], turn = new HarnessTurn(), emitted: EmittedParts = new Map()) {
  const chunks: UIMessageChunk[] = [];
  for (const line of lines) {
    if (turn.apply(line)) chunks.push(...harnessChunks(turn.parts(), emitted));
  }
  chunks.push(...harnessChunks(turn.parts(true), emitted));
  return { turn, emitted, chunks };
}

describe("Claude Code turn events", () => {
  const turn = fold(fixture("claude-tools.ndjson"));
  const parts = harnessMessageParts(turn.parts(true));

  it("renders shell, file and MCP tools with command- and file-level detail", () => {
    expect(parts.map((part) => part.type)).toEqual([
      "tool-bash", "tool-bash", "tool-write", "tool-edit", "tool-read", "dynamic-tool", "text",
    ]);
    expect(parts[0]).toMatchObject({
      state: "output-available",
      input: { command: "ls -la /home/user | head -5" },
      output: { content: expect.stringContaining(".base-apt-packages.txt") },
    });
    expect(parts[2]).toMatchObject({
      input: { path: "/home/user/notes/hello-claude.txt", content: "hello from claude" },
      output: { details: { path: "/home/user/notes/hello-claude.txt", diff: { renderer: "pierre", newContent: "hello from claude", patch: expect.stringContaining("+hello from claude") } } },
    });
    expect(parts[3]).toMatchObject({
      input: { path: "/home/user/notes/hello-claude.txt", edits: [{ oldText: "hello from claude", newText: "goodbye from claude" }] },
      output: { details: { path: "/home/user/notes/hello-claude.txt", diff: { renderer: "pierre", patch: expect.stringContaining("+goodbye from claude") } } },
    });
    expect(parts[5]).toMatchObject({ toolName: "spike.spike_echo", input: { text: "ping" }, output: "SPIKE:ping" });
    expect(parts[6]).toEqual({
      type: "text",
      text: "The file now contains \"goodbye from claude\", and spike_echo returned \"SPIKE:ping\".",
      state: "done",
    });
    expect(turn.outcome).toEqual({ status: "finished" });
  });

  it("ends a stream resumed from a cursor with the same parts as the uninterrupted one", () => {
    expect(harnessMessageParts(fold(fixture("claude-tools-resumed.ndjson")).parts(true))).toEqual(parts);
  });

  it("emits nothing twice when the same events arrive again, and the client ends with the persisted parts", async () => {
    const lines = fixture("claude-tools.ndjson");
    const first = streamChunks(lines);
    const replay = streamChunks(lines, first.turn, first.emitted);
    expect(replay.chunks).toEqual([]);
    expect((await clientMessage(first.chunks))?.parts).toEqual(parts);
  });

  it("rebuilds the whole message from a replay after the worker that streamed half of it is gone", async () => {
    const lines = fixture("claude-tools.ndjson");
    const half = streamChunks(lines.slice(0, 6));
    const recovered = streamChunks(lines);
    expect(half.turn.outcome).toBeUndefined();
    expect((await clientMessage(recovered.chunks))?.parts).toEqual(parts);
  });

  it("shows a running tool before its result and settles it in place", () => {
    const lines = fixture("claude-interrupt.ndjson");
    const running = fold(lines.slice(0, lines.findIndex((line) => line.type === "event" && line.event.data.status === "interrupted")));
    expect(harnessMessageParts(running.parts()).at(-1)).toMatchObject({
      type: "tool-bash",
      state: "input-available",
      input: { command: "sleep 120 && touch /home/user/notes/should-not-exist" },
    });
    expect(fold(lines).outcome).toEqual({ status: "interrupted" });
    expect(harnessMessageParts(running.parts(true)).at(-1)).toMatchObject({ type: "tool-bash", state: "output-error" });
  });

  it("keeps the work a steer added to the running turn without showing the steer prompt", () => {
    const steered = harnessMessageParts(fold(fixture("claude-steer.ndjson")).parts(true));
    expect(steered.filter((part) => part.type === "tool-write").map((part) => "input" in part && part.input))
      .toEqual([{ path: "/home/user/notes/a.txt", content: "A" }, { path: "/home/user/notes/steered.txt", content: "STEERED" }]);
    expect(steered.some((part) => part.type === "text" && part.text.includes("message from the user"))).toBe(false);
  });
});

describe("failed turns", () => {
  it("carries the harness's reason when a credential is rejected", () => {
    const turn = fold(fixture("codex-bad-key.ndjson"));
    expect(turn.outcome?.status).toBe("failed");
    expect(turn.outcome?.error).toContain("OpenAI rejected the API key");
    expect(turn.parts(true)).toEqual([]);
  });
});

describe("a stream that drops mid-reply", () => {
  it("keeps one copy of the reply when the replay records it without its streamed message id", async () => {
    const first = fixture("claude-tools.ndjson");
    const finalResponse = first.findLastIndex((line) => line.type === "event" && line.event.type === "response");
    const before = streamChunks(first.slice(0, finalResponse));
    const after = streamChunks(fixture("claude-tools-resumed.ndjson"), before.turn, before.emitted);
    expect(harnessMessageParts(after.turn.parts(true)).filter((part) => part.type === "text")).toHaveLength(1);
    const chunks = [...before.chunks, ...after.chunks];
    expect(chunks.filter((chunk) => chunk.type === "text-start")).toHaveLength(1);
    expect((await clientMessage(chunks))?.parts.filter((part) => part.type === "text")).toHaveLength(1);
  });

  it("does not let a new message that starts like an earlier replayed reply take that reply's place", async () => {
    const replay = fixture("claude-tools-resumed.ndjson").filter((line) => line.type !== "done");
    const next: HarnessLine[] = [
      { type: "text_delta", messageId: "next-message", offset: 0, text: "The file now" },
      { type: "text_delta", messageId: "next-message", offset: 12, text: " looks right." },
    ];
    const { turn, chunks } = streamChunks([...replay, ...next]);
    const texts = harnessMessageParts(turn.parts(true)).flatMap((part) => part.type === "text" ? [part.text] : []);
    expect(texts).toHaveLength(2);
    expect(texts[1]).toBe("The file now looks right.");
    expect((await clientMessage(chunks))?.parts.filter((part) => part.type === "text")).toHaveLength(2);
  });
});
