import type { UIMessage, UIMessageChunk } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { buildConversation, conversationMessages, INTERRUPTED_TOOL_CALL, replayChunks, RESUME_NOTE, resumableParts, type Part } from "./conversation";
import { TurnRecorder } from "./record";

const said = (id: string, role: "user" | "assistant", ...parts: Part[]): UIMessage => ({ id, role, parts });
const text = (value: string): Part => ({ type: "text", text: value, state: "done" });
const bash = (id: string, command: string, output: object = { ok: true, text: `output of ${id}` }) =>
  ({ type: "tool-bash", toolCallId: id, state: "output-available", input: { command }, output }) as Part;
const step = (...parts: Part[]): Part[] => [{ type: "step-start" }, ...parts];
const summary = (data: object): Part => ({ type: "data-compaction", data: { summary: "Fixed sum().", readFiles: [], modifiedFiles: ["sum.js"], tokensBefore: 1, kept: 0, ...data } }) as Part;

const messages = (history: UIMessage[], partial: Part[] = [], context?: string) =>
  conversationMessages(buildConversation({ preamble: "The workspace.", history, request: { text: "Now add a test", context }, partial }));

function record(chunks: readonly UIMessageChunk[]) {
  const recorder = new TurnRecorder();
  for (const chunk of chunks) recorder.apply(chunk);
  return JSON.parse(JSON.stringify(recorder.parts)) as Part[];
}

describe("buildConversation", () => {
  it("replays earlier turns with their tool calls and results, and without reasoning", () => {
    const sent = messages([
      said("u1", "user", text("Fix the bug"), { type: "file", mediaType: "image/png", filename: "bug.png", url: "https://r2.test/bug.png" }),
      said("a1", "assistant",
        ...step({ type: "reasoning", text: "thinking hard" }, bash("c1", "ls"), bash("c2", "false", { ok: false, text: "exit 1" })),
        ...step(text("Fixed it in src/app.ts."))),
    ]);
    expect(sent).toEqual([
      { role: "user", content: "The workspace." },
      { role: "user", content: "Fix the bug\n\n[Attached file: bug.png]" },
      { role: "assistant", content: [
        { type: "tool-call", toolCallId: "c1", toolName: "bash", input: { command: "ls" } },
        { type: "tool-call", toolCallId: "c2", toolName: "bash", input: { command: "false" } },
      ] },
      { role: "tool", content: [
        { type: "tool-result", toolCallId: "c1", toolName: "bash", output: { type: "text", value: "output of c1" } },
        { type: "tool-result", toolCallId: "c2", toolName: "bash", output: { type: "error-text", value: "exit 1" } },
      ] },
      { role: "assistant", content: [{ type: "text", text: "Fixed it in src/app.ts." }] },
      { role: "user", content: [{ type: "text", text: "Now add a test" }] },
    ]);
  });

  it("sends an earlier turn the same way every time, so the provider can cache it", () => {
    const history = [said("u1", "user", text("Fix the bug")), said("a1", "assistant", ...step(bash("c1", "ls")), ...step(text("Done.")))];
    const later = [...history, said("u2", "user", text("Now add a test")), said("a2", "assistant", ...step(text("Added.")))];
    expect(messages(later).slice(0, 5)).toEqual(messages(history).slice(0, 5));
  });

  it("leaves out calls that never finished and calls stripped of their input by age", () => {
    const sent = messages([
      said("a1", "assistant",
        { type: "tool-bash", toolCallId: "running", state: "input-available", input: { command: "sleep" } } as Part,
        text("Looking.")),
    ]);
    expect(JSON.stringify(sent)).not.toContain("running");
    expect(JSON.stringify(sent)).toContain("Looking.");
  });

  it("gives a patch call the result its protocol needs, without the id of an item OpenAI did not store", () => {
    const sent = messages([said("a1", "assistant",
      { ...text("Patching."), providerMetadata: { openai: { itemId: "msg_1", phase: "commentary" } } } as Part,
      { type: "tool-apply_patch", toolCallId: "c1", state: "output-available", input: { callId: "c1", operation: { type: "delete_file", path: "a" } }, callProviderMetadata: { openai: { itemId: "apc_1" } }, output: { status: "completed", output: "Deleted a." } } as Part,
    )]);
    expect(sent[1]).toMatchObject({ content: [
      { type: "text", providerOptions: { openai: { phase: "commentary" } } },
      { type: "tool-call", toolCallId: "c1" },
    ] });
    expect(JSON.stringify(sent)).not.toContain("apc_1");
    expect(sent[2]).toMatchObject({ content: [{ output: { type: "json", value: { status: "completed" } } }] });
  });

  it("starts from the last summary and the steps it kept, across turns", () => {
    const history = [
      said("u1", "user", text("Fix the bug")),
      said("a1", "assistant", ...step(bash("c1", "old")), ...step(bash("c2", "kept")), summary({ kept: 1, request: "Fix the bug" }), ...step(text("Fixed."))),
    ];
    const sent = messages(history);
    expect(sent.map((message) => message.role)).toEqual(["user", "user", "assistant", "tool", "assistant", "user"]);
    expect(sent[1]!.content).toContain("Fixed sum().");
    expect(sent[1]!.content).toContain("<modified-files>\nsum.js");
    expect(sent[1]!.content).toContain("<request>\nFix the bug");
    expect(JSON.stringify(sent)).toContain("output of c2");
    expect(JSON.stringify(sent)).not.toContain("output of c1");
  });

  it("repeats the turn's context after a summary only when the request it came with is gone", () => {
    const times = (partial: Part[]) => JSON.stringify(messages([], partial, "Today is Monday.")).split("Today is Monday.").length - 1;
    expect(times([])).toBe(1);
    expect(times([...step(bash("c1", "ls")), summary({ kept: 2 }), ...step(bash("c2", "ls"))])).toBe(1);
    expect(times([...step(bash("c1", "ls")), summary({ kept: 1 }), ...step(bash("c2", "ls"))])).toBe(1);
    expect(messages([], [...step(bash("c1", "ls")), summary({ kept: 1 })], "Today is Monday.")[1]!.content).toContain("Today is Monday.");
  });

  describe("marking the history for the provider's cache", () => {
    const historyOptions = { anthropic: { cacheControl: { type: "ephemeral" } } };
    const marked = (history: UIMessage[], partial: Part[] = []) =>
      conversationMessages(buildConversation({ preamble: "The workspace.", history, request: { text: "Now add a test" }, partial, historyOptions }))
        .flatMap((message) => message.providerOptions ? [{ role: message.role, content: JSON.stringify(message.content), providerOptions: message.providerOptions }] : []);
    const mark = (role: string, content: string) => ({ role, content: expect.stringContaining(content), providerOptions: historyOptions });
    const longTurn = Array.from({ length: 12 }, (_, index) => step(bash(`c${index}`, "ls"))).flat();
    const first = [said("u1", "user", text("Fix the bug")), said("a1", "assistant", ...step(text("Fixed.")))];

    it("marks where the last turn's history ended as well as the end, so a long turn does not push it out of reach", () => {
      expect(marked([...first, said("u2", "user", text("Run it")), said("a2", "assistant", ...longTurn)])).toEqual([
        mark("assistant", "Fixed."),
        mark("tool", "output of c11"),
      ]);
    });

    it("marks the message before the last one when a turn left no reply", () => {
      expect(marked([...first, said("u2", "user", text("Run it")), said("u3", "user", text("Hello?"))])).toEqual([mark("user", "Run it"), mark("user", "Hello?")]);
    });

    it("marks only the end when there is a single earlier turn", () => {
      expect(marked(first)).toEqual([mark("assistant", "Fixed.")]);
    });

    it("marks nothing in an empty history or right after a summary that kept nothing", () => {
      expect(marked([])).toEqual([]);
      expect(marked([...first, said("u2", "user", text("Run it")), said("a2", "assistant", ...longTurn, summary({ kept: 0 }))])).toEqual([]);
    });

    it("marks only the end when a summary kept steps but not the message that started them", () => {
      expect(marked([...first, said("u2", "user", text("Run it")), said("a2", "assistant", ...longTurn, summary({ kept: 2 }))])).toEqual([mark("tool", "output of c11")]);
    });

    it("adds no mark for a resumed turn or a summary inside it", () => {
      const history = [...first, said("u2", "user", text("Run it")), said("a2", "assistant", ...longTurn)];
      expect(marked(history, step(bash("p1", "ls")))).toHaveLength(2);
      expect(marked(history, [...step(bash("p1", "ls")), summary({ kept: 20 }), ...step(bash("p2", "ls"))])).toHaveLength(2);
      expect(marked(history, [...step(bash("p1", "ls")), summary({ kept: 1 }), ...step(bash("p2", "ls"))])).toEqual([]);
    });
  });

  it("ignores a summary in a shape it does not know", () => {
    const sent = JSON.stringify(messages([said("a1", "assistant", text("Before."), { type: "data-compaction", data: { summary: "old" } } as Part, text("After."))]));
    expect(sent).toContain("Before.");
    expect(sent).not.toContain("old");
  });

  describe("marking earlier questions for the provider's cache", () => {
    const questionOptions = { openai: { promptCacheBreakpoint: { mode: "explicit" } } };
    const sent = (history: UIMessage[], partial: Part[] = [], options: { questionOptions?: typeof questionOptions } = { questionOptions }) => conversationMessages(buildConversation({
      preamble: "The workspace.",
      history,
      request: { text: "Now add a test", context: "Today is Monday.", files: [{ type: "file", mediaType: "image/png", data: "aGk=" }] },
      partial,
      ...options,
    }));
    const marked = (value: string) => ({ role: "user", content: [{ type: "text", text: value, providerOptions: questionOptions }] });
    const withMarks = (sentMessages: ReturnType<typeof sent>) => sentMessages.filter((message) => JSON.stringify(message).includes("promptCacheBreakpoint"));
    const unmarked = (sentMessages: ReturnType<typeof sent>) => sentMessages.map((message) =>
      message.role === "user" && typeof message.content !== "string" && message.content[0]?.type === "text" && message.content[0].providerOptions
        ? { role: "user", content: message.content[0].text }
        : message);
    const turn = (n: number, steps = 1) => [
      said(`u${n}`, "user", text(`Question ${n}`)),
      said(`a${n}`, "assistant", ...Array.from({ length: steps }, (_, index) => step(bash(`c${n}-${index}`, "ls"))).flat(), ...step(text(`Answer ${n}`))),
    ];

    it("marks the last two earlier questions and nothing else", () => {
      expect(withMarks(sent([...turn(1), ...turn(2), ...turn(3)]))).toEqual([marked("Question 2"), marked("Question 3")]);
      expect(withMarks(sent([...turn(1), ...turn(2), ...turn(3)], step(bash("now", "ls"))))).toEqual([marked("Question 2"), marked("Question 3")]);
    });

    it("marks the only earlier question, and nothing on a thread's first turn", () => {
      expect(withMarks(sent(turn(1)))).toEqual([marked("Question 1")]);
      expect(withMarks(sent([]))).toEqual([]);
    });

    it("marks only questions a summary kept", () => {
      const summarized = [...turn(1), said("u2", "user", text("Question 2")), said("a2", "assistant", ...step(bash("c2", "ls")), summary({ kept: 1 }), ...step(text("Answer 2")))];
      expect(withMarks(sent(summarized))).toEqual([]);
      expect(withMarks(sent([...summarized, ...turn(3)]))).toEqual([marked("Question 3")]);
      expect(withMarks(sent(turn(1), [...step(bash("now", "ls")), summary({ kept: 1 })]))).toEqual([]);
    });

    it("marks a question with images and several texts once, at its end", () => {
      const history = [said("u1", "user", text("Look at this"), { type: "file", mediaType: "image/png", filename: "bug.png", url: "https://r2.test/bug.png" }, text("and fix it"))];
      expect(withMarks(sent(history))).toEqual([marked("Look at this\n\n[Attached file: bug.png]\n\nand fix it")]);
    });

    it("changes nothing else in the history, from one turn to the next and after a long turn", () => {
      const before = [...turn(1), ...turn(2)];
      const after = [...before, ...turn(3, 22)];
      expect(unmarked(sent(after))).toEqual(sent(after, [], {}));
      expect(unmarked(sent(after)).slice(0, sent(before).length - 1)).toEqual(unmarked(sent(before)).slice(0, -1));
      expect(withMarks(sent(before)).at(-1)).toEqual(withMarks(sent(after))[0]);
    });
  });
});

describe("resuming a turn on a new worker", () => {
  it("marks the call the old worker left running as interrupted and asks the model to continue", () => {
    const saved = [...step(bash("c1", "ls")), ...step({ type: "tool-bash", toolCallId: "c2", state: "input-available", input: { command: "pnpm test" } } as Part)];
    const parts = resumableParts(saved);
    expect(parts.at(-1)).toMatchObject({ state: "output-error", errorText: INTERRUPTED_TOOL_CALL });
    const sent = messages([], parts);
    expect(sent.map((message) => message.role)).toEqual(["user", "user", "assistant", "tool", "assistant", "tool", "user"]);
    expect(JSON.stringify(sent)).toContain(INTERRUPTED_TOOL_CALL);
    expect(sent.at(-1)).toEqual({ role: "user", content: RESUME_NOTE });
  });

  it("gives an interrupted patch the failed result its protocol requires", () => {
    const parts = resumableParts([{ type: "tool-apply_patch", toolCallId: "c1", state: "input-available", input: { callId: "c1", operation: { type: "delete_file", path: "a" } } } as Part]);
    expect(messages([], parts)[3]).toMatchObject({ content: [{ output: { type: "json", value: { status: "failed", output: INTERRUPTED_TOOL_CALL } } }] });
  });

  it("replays saved parts to the new worker's stream exactly as they were saved", () => {
    const saved: Part[] = [
      ...step({ type: "reasoning", text: "hm", state: "done" }, text("Running."), bash("c1", "ls")),
      summary({ kept: 1 }),
      ...step({ type: "tool-bash", toolCallId: "c2", state: "output-error", input: { command: "x" }, errorText: "lost" } as Part),
    ];
    expect(record(replayChunks(saved))).toEqual(saved);
    expect(replayChunks([])).toEqual([]);
  });

  it("replays a call whose input the model got wrong as the same failed call", () => {
    const failed: UIMessageChunk[] = [
      { type: "start-step" },
      { type: "tool-input-error", toolCallId: "c1", toolName: "bash", input: "{\"command\":", errorText: "Invalid input." },
    ];
    const saved = record(failed);
    expect(record(replayChunks(saved))).toEqual(saved);
    expect(JSON.stringify(messages([], saved))).toContain("Invalid input.");
  });

  it("omits dead reasoning provider metadata from recorded parts, resumed parts, and replayed chunks while keeping text phase", () => {
    const recorder = new TurnRecorder();
    recorder.apply({ type: "start-step" });
    recorder.apply({
      type: "reasoning-start",
      id: "r1",
      providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: "enc_start" } },
    });
    recorder.apply({
      type: "reasoning-delta",
      id: "r1",
      delta: "Check ",
      providerMetadata: { openai: { itemId: "rs_1" } },
    });
    const beforeSignature = recorder.version;
    recorder.apply({
      type: "reasoning-delta",
      id: "r1",
      delta: "",
      providerMetadata: { anthropic: { signature: "sig_abc" } },
    });
    expect(recorder.version).toBe(beforeSignature);
    recorder.apply({ type: "reasoning-delta", id: "r1", delta: "tests." });
    recorder.apply({
      type: "reasoning-end",
      id: "r1",
      providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: "enc_end" } },
    });
    recorder.apply({
      type: "text-start",
      id: "t1",
      providerMetadata: { openai: { itemId: "msg_1", phase: "commentary" } },
    });
    recorder.apply({ type: "text-delta", id: "t1", delta: "Running tests." });
    recorder.apply({
      type: "text-end",
      id: "t1",
      providerMetadata: { openai: { itemId: "msg_1", phase: "commentary" } },
    });

    expect(recorder.parts).toEqual([
      { type: "step-start" },
      { type: "reasoning", text: "Check tests.", state: "done" },
      { type: "text", text: "Running tests.", state: "done", providerMetadata: { openai: { itemId: "msg_1", phase: "commentary" } } },
    ]);

    const legacy: Part[] = [
      { type: "step-start" },
      {
        type: "reasoning",
        text: "Legacy thought.",
        state: "streaming",
        providerMetadata: { anthropic: { signature: "legacy_sig" } },
      },
      {
        type: "text",
        text: "Still working.",
        state: "streaming",
        providerMetadata: { openai: { itemId: "msg_2", phase: "commentary" } },
      },
    ];
    expect(resumableParts(legacy)).toEqual([
      { type: "step-start" },
      { type: "reasoning", text: "Legacy thought.", state: "done" },
      { type: "text", text: "Still working.", state: "done", providerMetadata: { openai: { itemId: "msg_2", phase: "commentary" } } },
    ]);
    const replayed = replayChunks(legacy);
    expect(JSON.stringify(replayed)).not.toContain("legacy_sig");
    expect(replayed).toContainEqual({
      type: "text-end",
      id: "replay-2",
      providerMetadata: { openai: { itemId: "msg_2", phase: "commentary" } },
    });
  });
});
