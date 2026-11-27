import { createSandbox } from "@opencoredev/sandbox-sdk";
import { sandboxTools } from "@opencoredev/sandbox-sdk/ai";
import { memory } from "@opencoredev/sandbox-sdk/memory";
import type { ToolExecutionOptions } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { cacheDirectoryStats } from "./sdk-attach";

const options: ToolExecutionOptions<Record<string, never>> = { toolCallId: "call", messages: [], context: {} };

async function setup() {
  const base = memory();
  const stats: string[] = [];
  const stat = base.files.stat.bind(base.files);
  base.files.stat = (id, path) => {
    stats.push(path);
    return stat(id, path);
  };
  const box = await createSandbox(cacheDirectoryStats(base));
  await box.files.write("/workspace/repo/src/a.ts", "one\n");
  const tools = sandboxTools(box, { root: "/workspace/repo" });
  const call = async (name: string, input: unknown) => {
    stats.length = 0;
    let text = "";
    for await (const output of tools[name]!.execute!(input as never, options) as AsyncIterable<{ text: string }>) {
      text = output.text;
    }
    return { text, stats: [...stats] };
  };
  return { box, call };
}

describe("cacheDirectoryStats", () => {
  it("stops re-checking known directories before every tool call", async () => {
    const { call } = await setup();

    expect((await call("run", { command: "true" })).stats).toEqual(["/workspace", "/workspace/repo"]);
    expect((await call("run", { command: "true" })).stats).toEqual([]);
    const read = await call("read_file", { path: "src/a.ts" });
    expect(read.text).toContain("1: one");
    expect(read.stats).toEqual(["/workspace/repo/src", "/workspace/repo/src/a.ts", "/workspace/repo/src/a.ts"]);
    expect((await call("read_file", { path: "src/a.ts" })).stats).toEqual(["/workspace/repo/src/a.ts", "/workspace/repo/src/a.ts"]);
  });

  it("re-checks directories below a command's working directory after it runs", async () => {
    const { call } = await setup();
    await call("read_file", { path: "src/a.ts" });
    await call("run", { command: "true" });

    expect((await call("read_file", { path: "src/a.ts" })).stats).toEqual([
      "/workspace/repo/src",
      "/workspace/repo/src/a.ts",
      "/workspace/repo/src/a.ts",
    ]);
  });

  it("re-reads file stats so sizes stay fresh", async () => {
    const { box, call } = await setup();
    await call("read_file", { path: "src/a.ts" });
    await box.files.write("/workspace/repo/src/a.ts", "one\ntwo\n");

    expect((await call("read_file", { path: "src/a.ts" })).text).toContain("2: two");
  });

  it("forgets directories after a removal", async () => {
    const { box, call } = await setup();
    await call("read_file", { path: "src/a.ts" });
    await box.files.remove("/workspace/repo/src", { recursive: true });

    expect((await call("read_file", { path: "src/a.ts" })).stats).toContain("/workspace/repo/src");
  });
});
