import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isStepCount, readUIMessageStream, streamText, toUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { hostSession } from "../test/host";
import { scriptedModel } from "../test/model";
import { earlierTurns, INTERRUPTED_TOOL_CALL, replayChunks, RESUME_NOTE, resumableParts, resumeMessages } from "./history";
import { TurnRecorder } from "./record";
import { machineTools } from "./tools";

type Part = UIMessage["parts"][number];

const said = (id: string, role: "user" | "assistant", parts: Part[]): UIMessage => ({ id, role, parts });
const text = (value: string): Part => ({ type: "text", text: value });

async function turnChunks() {
  const tools = machineTools(await hostSession(mkdtempSync(join(tmpdir(), "autopr-history-"))));
  const model = scriptedModel(
    { tool: "write_file", id: "call-1", input: { path: "a.txt", content: "one\n" } },
    { tool: "read_file", id: "call-2", input: { path: "a.txt" } },
    { text: "Wrote and read a.txt." },
  );
  const result = streamText({ model, messages: [{ role: "user", content: "Go" }], tools, stopWhen: isStepCount(5) });
  const chunks: UIMessageChunk[] = [];
  for await (const chunk of toUIMessageStream({ stream: result.stream, tools, sendStart: false, sendFinish: false })) chunks.push(chunk);
  return { chunks, tools };
}

const replayed = (chunks: readonly UIMessageChunk[]) => new ReadableStream<UIMessageChunk>({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk);
    controller.close();
  },
});

function record(chunks: readonly UIMessageChunk[], initial: readonly Part[] = []) {
  const recorder = new TurnRecorder(initial);
  for (const chunk of chunks) recorder.apply(chunk);
  return recorder;
}

describe("earlierTurns", () => {
  it("keeps what was said and leaves out tool calls, reasoning and replies with no text", () => {
    const history = earlierTurns([
      said("u1", "user", [text("Fix the bug"), { type: "file", mediaType: "image/png", filename: "bug.png", url: "https://r2.test/bug.png" }]),
      said("a1", "assistant", [
        { type: "reasoning", text: "thinking hard" },
        { type: "tool-run", toolCallId: "c1", state: "output-available", input: { command: "ls" }, output: { text: "secret-output" } } as Part,
        text("Fixed it in src/app.ts."),
      ]),
      said("u2", "user", [text("Now add a test")]),
      said("a2", "assistant", [{ type: "tool-run", toolCallId: "c2", state: "input-available", input: { command: "pnpm test" } } as Part]),
    ]);
    expect(history).toEqual({
      omitted: 0,
      messages: [
        { role: "user", content: "Fix the bug\n\n[Attached file: bug.png]" },
        { role: "assistant", content: "Fixed it in src/app.ts." },
        { role: "user", content: "Now add a test" },
      ],
    });
  });

  it("drops the oldest messages of a long thread and starts on a user message", () => {
    const long = "x".repeat(20_000);
    const messages = Array.from({ length: 20 }, (_, index) =>
      said(`m${index}`, index % 2 === 0 ? "user" : "assistant", [text(`${index} ${long}`)]));
    const history = earlierTurns(messages);
    expect(history.omitted).toBeGreaterThan(0);
    expect(history.omitted + history.messages.length).toBe(20);
    expect(history.messages[0]?.role).toBe("user");
    expect(history.messages.at(-1)?.content).toContain("19 ");
  });
});

describe("TurnRecorder", () => {
  it("builds the same message from a turn's stream as the AI SDK's own reader", async () => {
    const { chunks } = await turnChunks();
    let read: UIMessage | undefined;
    for await (const message of readUIMessageStream({ stream: replayed(chunks) })) read = message;
    const recorded = record(chunks);
    expect(JSON.parse(JSON.stringify(recorded.parts))).toEqual(JSON.parse(JSON.stringify(read?.parts)));
    expect(recorded.parts.map((part) => part.type)).toEqual(["step-start", "tool-write_file", "step-start", "tool-read_file", "step-start", "text"]);
  });
});

describe("resuming a turn on a new worker", () => {
  it("marks the call the old worker left running as interrupted and shows the model everything else", async () => {
    const { chunks, tools } = await turnChunks();
    const secondCall = chunks.findIndex((chunk) => chunk.type === "tool-input-available" && chunk.toolCallId === "call-2");
    const saved = JSON.parse(JSON.stringify(record(chunks.slice(0, secondCall + 1)).parts)) as Part[];

    const parts = resumableParts(saved);
    expect(parts.at(-1)).toMatchObject({ type: "tool-read_file", state: "output-error", errorText: INTERRUPTED_TOOL_CALL });

    const messages = await resumeMessages(parts, tools);
    expect(messages.map((message) => message.role)).toEqual(["assistant", "tool", "assistant", "tool", "user"]);
    expect(JSON.stringify(messages[0])).toContain("a.txt");
    expect(messages[1]).toMatchObject({ content: [{ toolCallId: "call-1", output: { type: "text", value: expect.stringContaining("File written") } }] });
    expect(JSON.stringify(messages[3])).toContain(INTERRUPTED_TOOL_CALL);
    expect(messages.at(-1)).toEqual({ role: "user", content: RESUME_NOTE });
  });

  it("replays the saved parts to the new worker's stream exactly as they were saved", async () => {
    const { chunks } = await turnChunks();
    const saved = JSON.parse(JSON.stringify(resumableParts(record(chunks).parts))) as Part[];
    const again = record(replayChunks(saved));
    expect(JSON.parse(JSON.stringify(again.parts))).toEqual(saved);
  });

  it("replays a call whose input the model got wrong as the same failed call", () => {
    const failed = record([
      { type: "start-step" },
      { type: "tool-input-error", toolCallId: "call-1", toolName: "run", input: "{\"command\":", errorText: "Invalid input for tool run." },
    ]);
    const saved = JSON.parse(JSON.stringify(failed.parts)) as Part[];
    const chunks = JSON.parse(JSON.stringify(replayChunks(saved))) as UIMessageChunk[];
    expect(chunks[1]).toEqual({ type: "tool-input-error", toolCallId: "call-1", toolName: "run", input: "{\"command\":", errorText: "Invalid input for tool run." });
    expect(JSON.parse(JSON.stringify(record(chunks).parts))).toEqual(saved);
  });

  it("shows a resumed model every saved step, without the reasoning that only the old conversation could replay", async () => {
    const { tools } = await turnChunks();
    const saved = Array.from({ length: 12 }, (_, index): Part[] => [
      { type: "step-start" },
      { type: "reasoning", text: `thought ${index}`, state: "done", providerMetadata: { anthropic: { signature: `sig-${index}` } } },
      { type: "text", text: `step ${index}`, state: "done" },
      { type: "tool-run", toolCallId: `call-${index}`, state: "output-available", input: { command: "cat log" }, output: { text: `[${index}] output` } } as Part,
    ]).flat();
    const messages = await resumeMessages(saved, tools);
    const sent = JSON.stringify(messages);
    expect(sent).toContain("[0] output");
    expect(sent).toContain("[11] output");
    expect(sent).not.toContain("thought");
    expect(sent).not.toContain("sig-");
    expect(messages.at(-1)).toEqual({ role: "user", content: RESUME_NOTE });
  });

  it("drops the old tool traffic of a resumed turn only when the saved turn is very large", async () => {
    const { tools } = await turnChunks();
    const saved = Array.from({ length: 12 }, (_, index): Part[] => [
      { type: "step-start" },
      { type: "text", text: `step ${index}`, state: "done" },
      { type: "tool-run", toolCallId: `call-${index}`, state: "output-available", input: { command: "cat log" }, output: { text: `[${index}] ${"x".repeat(60_000)}` } } as Part,
    ]).flat();
    const sent = JSON.stringify(await resumeMessages(saved, tools));
    expect(sent).toContain("step 0");
    expect(sent).not.toContain("[5] x");
    expect(sent).toContain("[11] x");
  });

  it("resumes from the provider's summary when the turn was compacted, and replays the notice to the stream", async () => {
    const { tools } = await turnChunks();
    const saved: Part[] = [
      { type: "step-start" },
      { type: "tool-run", toolCallId: "call-old", state: "output-available", input: { command: "cat log" }, output: { text: "old output" } } as Part,
      { type: "data-compaction", data: { summary: "Fixed sum(); tests still fail in parse.js." } } as Part,
      { type: "step-start" },
      { type: "tool-run", toolCallId: "call-new", state: "output-available", input: { command: "node --test" }, output: { text: "new output" } } as Part,
    ];
    const sent = JSON.stringify(await resumeMessages(saved, tools));
    expect(sent).toContain("Fixed sum(); tests still fail in parse.js.");
    expect(sent).toContain("new output");
    expect(sent).not.toContain("old output");

    const recorder = new TurnRecorder();
    for (const chunk of replayChunks(saved)) recorder.apply(chunk);
    expect(recorder.parts).toEqual(saved);
  });

  it("resumes an OpenAI turn from its compaction item, sent back unchanged", async () => {
    const { tools } = await turnChunks();
    const item = { type: "custom", kind: "openai.compaction", providerMetadata: { openai: { type: "compaction", itemId: "cmp_1", encryptedContent: "enc" } } } as Part;
    const saved: Part[] = [
      { type: "step-start" },
      { type: "tool-run", toolCallId: "call-old", state: "output-available", input: { command: "cat log" }, output: { text: "old output" } } as Part,
      item,
      { type: "step-start" },
      { type: "tool-run", toolCallId: "call-new", state: "output-available", input: { command: "node --test" }, output: { text: "new output" } } as Part,
    ];
    const messages = await resumeMessages(saved, tools);
    const sent = JSON.stringify(messages);
    expect(sent).not.toContain("old output");
    expect(sent).toContain("new output");
    expect(messages[0]).toMatchObject({
      role: "assistant",
      content: expect.arrayContaining([expect.objectContaining({ type: "custom", kind: "openai.compaction", providerOptions: { openai: expect.objectContaining({ itemId: "cmp_1", encryptedContent: "enc" }) } })]),
    });

    const recorder = new TurnRecorder();
    for (const chunk of replayChunks(saved)) recorder.apply(chunk);
    expect(recorder.parts).toEqual(saved);
  });

  it("still sends OpenAI's compaction item when a very large resumed turn loses its old tool traffic", async () => {
    const { tools } = await turnChunks();
    const saved: Part[] = [
      { type: "custom", kind: "openai.compaction", providerMetadata: { openai: { type: "compaction", itemId: "cmp_1", encryptedContent: "enc" } } } as Part,
      ...Array.from({ length: 12 }, (_, index): Part[] => [
        { type: "step-start" },
        { type: "tool-run", toolCallId: `call-${index}`, state: "output-available", input: { command: "cat log" }, output: { text: `[${index}] ${"x".repeat(60_000)}` } } as Part,
      ]).flat(),
    ];
    const sent = JSON.stringify(await resumeMessages(saved, tools));
    expect(sent).not.toContain("[2] x");
    expect(sent).toContain("[11] x");
    expect(sent).toContain('"kind":"openai.compaction"');
    expect(sent).toContain("cmp_1");
  });

  it("gives an interrupted patch the failed result its protocol requires, not an error text", () => {
    const [part] = resumableParts([
      { type: "tool-apply_patch", toolCallId: "call-1", state: "input-available", input: { callId: "call-1", operation: { type: "delete_file", path: "a.txt" } }, callProviderMetadata: { openai: { itemId: "apc_1" } } } as unknown as Part,
    ]);
    expect(part).toEqual({
      type: "tool-apply_patch",
      toolCallId: "call-1",
      state: "output-available",
      input: { callId: "call-1", operation: { type: "delete_file", path: "a.txt" } },
      callProviderMetadata: { openai: { itemId: "apc_1" } },
      output: { status: "failed", output: INTERRUPTED_TOOL_CALL },
    });
  });

  it("has nothing to resume when the old worker saved nothing", async () => {
    expect(await resumeMessages([], {})).toEqual([]);
    expect(replayChunks([])).toEqual([]);
  });
});
