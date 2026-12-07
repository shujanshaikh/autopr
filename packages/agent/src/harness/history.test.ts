import { isStepCount, readUIMessageStream, streamText, toUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { memorySession, scriptedModel } from "../test/model";
import { earlierTurns, INTERRUPTED_TOOL_CALL, replayChunks, RESUME_NOTE, resumableParts, resumeMessages } from "./history";
import { TurnRecorder } from "./record";
import { machineTools } from "./tools";

type Part = UIMessage["parts"][number];

const said = (id: string, role: "user" | "assistant", parts: Part[]): UIMessage => ({ id, role, parts });
const text = (value: string): Part => ({ type: "text", text: value });

async function turnChunks() {
  const tools = machineTools(await memorySession());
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

  it("drops older tool traffic when the saved turn is too large to send again in full", async () => {
    const { tools } = await turnChunks();
    const big = "x".repeat(60_000);
    const saved = Array.from({ length: 12 }, (_, index): Part[] => [
      { type: "step-start" },
      { type: "text", text: `step ${index}`, state: "done" },
      { type: "tool-run", toolCallId: `call-${index}`, state: "output-available", input: { command: "cat big" }, output: { text: `[${index}] ${big}` } } as Part,
    ]).flat();
    const messages = await resumeMessages(saved, tools);
    const sent = JSON.stringify(messages);
    expect(sent.length).toBeLessThan(450_000);
    expect(sent).toContain("step 0");
    expect(sent).not.toContain(`[0] ${big.slice(0, 20)}`);
    expect(sent).toContain(`[11] ${big.slice(0, 20)}`);
    expect(messages.at(-1)).toEqual({ role: "user", content: RESUME_NOTE });
  });

  it("has nothing to resume when the old worker saved nothing", async () => {
    expect(await resumeMessages([], {})).toEqual([]);
    expect(replayChunks([])).toEqual([]);
  });
});
