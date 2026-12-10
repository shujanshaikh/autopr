import { jsonSchema, tool, type ModelMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { memorySession, promptText, scriptedModel } from "../test/model";
import { meteredModel, pruneToolTraffic, runHelperLoop, streamHarnessTurn } from "./loop";
import { machineTools } from "./tools";

const machine = () => memorySession({
  handlers: {
    echo: ({ args, stdout }) => {
      stdout(`${args.join(" ")}\n`);
      return 0;
    },
  },
});

const ask = (content: string): ModelMessage[] => [{ role: "user", content }];

async function drain(stream: AsyncIterable<{ type: string }>) {
  const types: string[] = [];
  for await (const part of stream) types.push(part.type);
  return types;
}

describe("streamHarnessTurn", () => {
  it("runs the model's tool calls on the machine and feeds the results back until it replies", async () => {
    const session = await machine();
    const model = scriptedModel(
      { tool: "write_file", id: "call-1", input: { path: "notes.txt", content: "hello\n" } },
      { tool: "run", id: "call-2", input: { command: "echo done" } },
      { text: "Wrote notes.txt." },
    );
    const turn = streamHarnessTurn({ model: { model }, instructions: "Be brief.", messages: ask("Write a note"), tools: machineTools(session) });
    const parts = await drain(turn.stream);

    expect(await turn.end()).toEqual({ status: "finished" });
    expect(new TextDecoder().decode(await session.sdk.files.read("/workspace/notes.txt", { as: "bytes" }))).toBe("hello\n");
    expect(parts.filter((type) => type === "tool-result")).not.toHaveLength(0);
    expect(promptText(model, 1)).toContain("notes.txt");
    expect(promptText(model, 2)).toContain("done");
    expect(turn.usage).toMatchObject({ modelCalls: 3, inputTokens: 300, outputTokens: 60, cachedInputTokens: 120, contextTokens: 120 });
  });

  it("sends a machine tool's result once, not every chunk of its output as it streams", async () => {
    const session = await memorySession({
      handlers: {
        chatty: ({ stdout }) => {
          for (let line = 0; line < 20; line += 1) stdout(`line ${line}\n`);
          return 0;
        },
      },
    });
    const model = scriptedModel({ tool: "run", id: "call-1", input: { command: "chatty" } }, { text: "Done." });
    const turn = streamHarnessTurn({ model: { model }, instructions: "", messages: ask("Go"), tools: machineTools(session) });
    const results = [];
    for await (const part of turn.stream) if (part.type === "tool-result") results.push(part);

    expect(await turn.end()).toEqual({ status: "finished" });
    expect(results).toHaveLength(1);
    expect(results[0]).not.toHaveProperty("preliminary", true);
    expect(promptText(model, 1)).toContain("line 19");
  });

  it("meters a model call as soon as it replies, while its tool still runs", async () => {
    const metered: Array<number | undefined> = [];
    const meteredWhenToolRan: number[] = [];
    const base = { model: scriptedModel({ tool: "slow", id: "call-1", input: {} }, { text: "Done." }) };
    const turn = streamHarnessTurn({
      model: meteredModel(base, ({ inputTokens }) => void metered.push(inputTokens)),
      instructions: "",
      messages: ask("Go"),
      tools: {
        slow: tool({
          inputSchema: jsonSchema<object>({ type: "object" }),
          execute: async () => {
            await new Promise((resolve) => setTimeout(resolve, 50));
            meteredWhenToolRan.push(metered.length);
            return "ok";
          },
        }),
      },
    });
    await drain(turn.stream);

    expect(meteredWhenToolRan).toEqual([1]);
    expect(metered).toEqual([100, 100]);
  });

  it("stops at a step boundary when its time is up, so a new worker can continue", async () => {
    const session = await machine();
    const model = scriptedModel({ tool: "run", id: "call-1", input: { command: "echo one" } }, { text: "never asked" });
    const turn = streamHarnessTurn({ model: { model }, instructions: "", messages: ask("Go"), tools: machineTools(session), stopAt: Date.now() - 1 });
    await drain(turn.stream);
    expect(await turn.end()).toEqual({ status: "out-of-time" });
    expect(model.doStreamCalls).toHaveLength(1);
  });

  it("reports the provider's error instead of a reply", async () => {
    const session = await machine();
    const model = scriptedModel({ error: new Error("invalid x-api-key") });
    const turn = streamHarnessTurn({ model: { model }, instructions: "", messages: ask("Go"), tools: machineTools(session) });
    await drain(turn.stream);
    expect(await turn.end()).toMatchObject({ status: "failed", error: { message: "invalid x-api-key" } });
  });

  it("fails a turn whose reply was cut off at the output limit instead of calling it done", async () => {
    const turn = streamHarnessTurn({ model: { model: scriptedModel({ text: "I will now edit", cutOff: true }) }, instructions: "", messages: ask("Go"), tools: {} });
    await drain(turn.stream);
    expect(await turn.end()).toMatchObject({ status: "failed", error: { message: expect.stringContaining("cut off") } });
  });

  it("sends the whole conversation on every step and leaves trimming to the provider, so earlier reasoning stays valid", async () => {
    const session = await machine();
    const calls = Array.from({ length: 8 }, (_, index) => ({
      tool: "run",
      id: `call-${index + 1}`,
      input: { command: `echo marker-${index + 1}` },
      ...(index === 6 ? { inputTokens: 900_000 } : {}),
    }));
    const model = scriptedModel(...calls, { text: "Done." });
    const turn = streamHarnessTurn({ model: { model }, instructions: "", messages: ask("Go"), tools: machineTools(session) });
    await drain(turn.stream);

    expect(await turn.end()).toEqual({ status: "finished" });
    expect(promptText(model, 7)).toContain("marker-1");
    expect(promptText(model, 8)).toContain("marker-1");
    expect(promptText(model, 8)).toContain("marker-8");
  });

  it("sends the instructions with the model's cache settings and the model's own options", async () => {
    const model = scriptedModel({ text: "Done." });
    const turn = streamHarnessTurn({
      model: {
        model,
        providerOptions: { anthropic: { effort: "high" } },
        instructionOptions: { anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } } },
      },
      instructions: "Be brief.",
      messages: ask("Go"),
      tools: {},
    });
    await drain(turn.stream);
    const call = model.doStreamCalls[0]!;
    expect(call.prompt[0]).toMatchObject({ role: "system", content: "Be brief.", providerOptions: { anthropic: { cacheControl: { ttl: "1h" } } } });
    expect(call.providerOptions).toMatchObject({ anthropic: { effort: "high" } });
  });

  it("fails a turn that reaches its step limit", async () => {
    const session = await machine();
    const model = scriptedModel({ tool: "run", id: "call-1", input: { command: "echo one" } }, { text: "never asked" });
    const turn = streamHarnessTurn({ model: { model }, instructions: "", messages: ask("Go"), tools: machineTools(session), maxSteps: 1 });
    await drain(turn.stream);
    expect(await turn.end()).toMatchObject({ status: "failed", error: { message: expect.stringContaining("1 steps") } });
  });
});

describe("runHelperLoop", () => {
  it("gives a read-only helper no file-editing tools and returns its last reply", async () => {
    const session = await machine();
    const tools = machineTools(session, "read");
    expect(Object.keys(tools)).not.toContain("write_file");
    expect(Object.keys(tools)).not.toContain("edit_file");
    const model = scriptedModel({ tool: "run", id: "call-1", input: { command: "echo found it" } }, { text: "It is in notes.txt." });
    const result = await runHelperLoop({ model: { model }, instructions: "", messages: ask("Find it"), tools });
    expect(result).toMatchObject({ text: "It is in notes.txt.", complete: true, usage: { modelCalls: 2 } });
    expect(promptText(model, 1)).toContain("found it");
  });
});

describe("pruneToolTraffic", () => {
  const call = (id: string): ModelMessage => ({
    role: "assistant",
    content: [{ type: "text", text: `calling ${id}` }, { type: "tool-call", toolCallId: id, toolName: "run", input: {} }],
  });
  const result = (id: string): ModelMessage => ({
    role: "tool",
    content: [{ type: "tool-result", toolCallId: id, toolName: "run", output: { type: "text", value: `output ${id}` } }],
  });

  it("drops old tool calls with their results, keeps what the agent said, and never splits a call from its result", () => {
    const messages: ModelMessage[] = [...ask("Go"), call("a"), result("a"), call("b"), result("b"), call("c"), result("c")];
    const pruned = pruneToolTraffic(messages, 3);
    expect(pruned.map((message) => message.role)).toEqual(["user", "assistant", "assistant", "tool", "assistant", "tool"]);
    expect(JSON.stringify(pruned)).not.toContain("output a");
    expect(JSON.stringify(pruned)).toContain("calling a");
    expect(JSON.stringify(pruned.slice(-4))).toContain("output b");
  });
});
