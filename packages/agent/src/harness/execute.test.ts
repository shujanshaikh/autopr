import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { jsonSchema, tool, type ToolSet } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { hostSession } from "../test/host";
import { promptText, scriptedModel } from "../test/model";
import { decodeAutomationResult } from "./automations";
import { executeTool, machineCodeTools } from "./execute";
import { streamHarnessTurn } from "./loop";
import { machineTools } from "./tools";

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), "autopr-execute-"));
  writeFileSync(join(dir, "a.txt"), "alpha\n");
  writeFileSync(join(dir, "b.txt"), "beta\n");
  const session = await hostSession(dir);
  const tools: ToolSet = {
    ...machineTools(session),
    apply_patch: tool({ description: "", inputSchema: jsonSchema({ type: "object", properties: {} }), execute: async () => "patched" }),
    thread_read: tool({ description: "", inputSchema: jsonSchema({ type: "object", properties: {} }), execute: async () => "history" }),
  };
  const withCode: ToolSet = {
    ...tools,
    ...executeTool(tools, { github: { description: "GET a path.", call: async (input) => ({ asked: input }) } }),
  };
  const execute = async (code: string): Promise<unknown> =>
    await withCode.execute?.execute?.({ code }, { toolCallId: "call-1", messages: [], abortSignal: undefined, context: {} });
  return { session, withCode, execute };
}

describe("execute", () => {
  it("scripts the harness's own tools and returns only what the code returns", async () => {
    const { execute } = await harness();
    expect(await execute(`
      const files = (await tools.run({ command: "ls *.txt" })).output.split("\\n");
      const texts = await Promise.all(files.map((path) => tools.read_file({ path })));
      return texts.map(({ output }) => output.trim()).join("+");
    `)).toMatch(/alpha.*\+.*beta/s);
    expect(await execute('return Object.values(await tools.run({ command: "echo no; exit 3" })).join(" ")')).toBe("3 no");
    expect(await execute('return [await tools.thread_read(), await tools.github({ path: "/pulls" })]')).toContain('"/pulls"');
    expect(await execute("console.log('quiet')")).toBe("The code returned nothing.\n\nLog:\nquiet\n");
  });

  it("reports a failed call, and refuses input a tool's schema refuses", async () => {
    const { execute } = await harness();
    await expect(execute('console.log("step 1"); await tools.read_file({ path: "missing.txt" })')).rejects.toThrow(/step 1/);
    await expect(execute("await tools.run({ cmd: 'ls' })")).rejects.toThrow(/command/);
  });

  it("leaves file edits and helpers to direct calls, and lists what code can call", async () => {
    const { withCode, execute } = await harness();
    expect(await execute("return Object.keys(tools).sort().join(' ')"))
      .toBe("github process_logs read_file run start_process stop_process thread_read");
    expect(withCode.execute?.description).toContain("await tools.github(input): GET a path.");
  });

  it("works from a model's turn, and the model sees the returned value", async () => {
    const { withCode } = await harness();
    const model = scriptedModel(
      { tool: "execute", id: "call-1", input: { code: 'return "files: " + (await tools.run({ command: "ls *.txt | wc -l" })).output.trim()' } },
      { text: "There are two files." },
    );
    const turn = streamHarnessTurn({ model: { model }, instructions: "Help.", messages: [{ role: "user", content: "How many text files?" }], tools: withCode });
    expect(await turn.end()).toEqual({ status: "finished" });
    expect(promptText(model, 1)).toContain("files: 2");
  });
});

describe("machineCodeTools", () => {
  it("opens the machine only when the code uses it", async () => {
    const { session } = await harness();
    let opened = 0;
    const tools = machineCodeTools(async () => {
      opened += 1;
      return session;
    });
    expect(opened).toBe(0);
    expect(await tools.run?.({ command: "cat a.txt" }, new AbortController().signal)).toEqual({ exitCode: 0, output: "alpha" });
    expect(opened).toBe(1);
  });
});

describe("decodeAutomationResult", () => {
  it("accepts nothing or { state, done, send }, and nothing else", () => {
    expect(decodeAutomationResult(null)).toEqual({});
    expect(decodeAutomationResult({ state: null, done: true, send: { prompt: "Fix CI." } })).toEqual({ state: null, done: true, send: { prompt: "Fix CI." } });
    for (const value of ["Fix CI.", { prompt: "Fix CI." }, { send: { prompt: " " } }, { send: { prompt: "Hi", to: "t2" } }]) {
      expect(decodeAutomationResult(value), JSON.stringify(value)).toBeUndefined();
    }
  });
});
