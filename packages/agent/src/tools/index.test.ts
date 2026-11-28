import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createSandbox, type Sandbox } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";
import type { ToolExecutionOptions, ToolSet } from "ai";
import { createHash } from "node:crypto";
import { Effect, Layer, ManagedRuntime } from "effect";

import { ComputerUse } from "../sandbox/computer-use";
import type { SandboxDesktop, SandboxSession } from "../sandbox/handle";
import { fakeHandle, fakeSession, sandboxesWithSession } from "../test/sandboxes";
import { CuaGateway, type CuaClient } from "./cua-client";
import { FileWriteLocks, makeSandboxTools, type SandboxToolsSettings } from "./index";
import { SubAgentError } from "./sub-agent";

const SDK_TOOLS = ["run", "read_file", "write_file", "edit_file", "start_process", "process_logs", "stop_process"];
const options: ToolExecutionOptions<Record<string, never>> = { toolCallId: "call", messages: [], context: {} };

let session: SandboxSession | undefined;
const runtime = ManagedRuntime.make(Layer.mergeAll(
  sandboxesWithSession(Effect.suspend(() => Effect.succeed(session!))),
  FileWriteLocks.layer,
  ComputerUse.layer,
  Layer.succeed(CuaGateway, CuaGateway.of({ client: () => Effect.succeed({} as CuaClient) })),
));
afterAll(() => runtime.dispose());

const build = (sandboxOptions: { provider: "daytona" | "e2b" | "boat"; cacheKey?: string; workDir: string }, settings?: SandboxToolsSettings) =>
  runtime.runPromise(makeSandboxTools(sandboxOptions, settings));

async function call(tools: ToolSet, name: string, input: unknown): Promise<string> {
  const result = tools[name]!.execute!(input, options) as AsyncIterable<{ text: string }>;
  let text = "";
  for await (const output of result) text = output.text;
  return text;
}

describe("makeSandboxTools", () => {
  let box: Sandbox | undefined;

  beforeEach(async () => {
    box = await createSandbox(memory({
      handlers: {
        serve: async (command) => {
          command.stdout("up\n");
          await new Promise((resolve) => command.signal.addEventListener("abort", resolve));
          return 0;
        },
      },
    }));
    await box.files.write("/workspace/repo/README.md", "# Repo\nold line\n");
  });

  afterEach(async () => {
    await box?.destroy();
    box = undefined;
  });

  function useProvider(provider: "daytona" | "e2b" | "boat", workDir = "/workspace/repo") {
    const desktop = provider === "boat" ? undefined : {} as SandboxDesktop;
    session = fakeSession(box!, { workDir, handle: fakeHandle({ provider, id: "sandbox-tools", desktop }) });
  }

  it.each(["daytona", "e2b", "boat"] as const)("gives %s the same Sandbox SDK tools", async (provider) => {
    useProvider(provider);
    const run = vi.fn(() => Effect.fail(new SubAgentError({ message: "unused" })));
    const tools = await build({ provider, cacheKey: "test", workDir: "/workspace/repo" }, { subAgent: { run } });
    expect(Object.keys(tools)).toEqual([...SDK_TOOLS, "sub-agent"]);
  });

  it("gives a read sub-agent no file-writing tools on the parent's connection", async () => {
    useProvider("boat");
    const run = vi.fn((_task: unknown, _tools: ToolSet) => Effect.succeed({ output: "done", stepCount: 1 }));
    const tools = await build({ provider: "boat", cacheKey: "test", workDir: "/workspace/repo" }, { subAgent: { run } });
    await tools["sub-agent"]!.execute!({ description: "Inspect", prompt: "Inspect README.md", access: "read" }, options);

    const subAgentTools = run.mock.calls[0]![1];
    expect(Object.keys(subAgentTools)).toEqual(["run", "read_file", "start_process", "process_logs", "stop_process"]);
    expect(subAgentTools.run).not.toBe(tools.run);
    expect(await call(subAgentTools, "read_file", { path: "README.md" })).toContain("old line");
  });

  it("gives a write sub-agent every file tool, in the parent's workspace when the provider cannot fork", async () => {
    useProvider("boat");
    const run = vi.fn((_task: unknown, _tools: ToolSet) => Effect.succeed({ output: "done", stepCount: 1 }));
    const tools = await build({ provider: "boat", cacheKey: "test", workDir: "/workspace/repo" }, { subAgent: { run } });
    const result = await tools["sub-agent"]!.execute!({ description: "Edit", prompt: "Edit README.md", access: "write" }, options) as {
      content: string;
    };

    const subAgentTools = run.mock.calls[0]![1];
    expect(Object.keys(subAgentTools)).toEqual(SDK_TOOLS);
    expect(await call(subAgentTools, "edit_file", { path: "README.md", find: "old line", replace: "new line" })).toMatch(/^OK /);
    expect(await box!.files.read("/workspace/repo/README.md")).toBe("# Repo\nnew line\n");
    expect(result.content).toContain("cannot fork machines");
  });

  it("adds the desktop only where the sandbox has one", async () => {
    useProvider("daytona");
    expect(Object.keys(await build({ provider: "daytona", workDir: "/workspace/repo" }, { computer: {} }))).toContain("computer");
    useProvider("boat");
    expect(Object.keys(await build({ provider: "boat", workDir: "/workspace/repo" }, { computer: {} }))).not.toContain("computer");
  });

  it("resolves paths from the working directory and keeps the agent inside it", async () => {
    useProvider("boat");
    const tools = await build({ provider: "boat", workDir: "/workspace/repo" });

    expect(await call(tools, "read_file", { path: "README.md" })).toContain("2: old line");
    expect(await call(tools, "edit_file", { path: "README.md", find: "old line", replace: "new line" })).toMatch(/^OK /);
    expect(await call(tools, "write_file", { path: "src/new.ts", content: "export {};\n" })).toMatch(/^OK /);
    expect(await box!.files.read("/workspace/repo/README.md")).toBe("# Repo\nnew line\n");
    expect(await box!.files.read("/workspace/repo/src/new.ts")).toBe("export {};\n");

    expect(await call(tools, "read_file", { path: "../outside" })).toMatch(/^FAILED[\s\S]*escapes tool root/);
    expect(await call(tools, "run", { command: "pwd" })).toContain("/workspace/repo");
  });

  it("keeps background process names apart between worktrees of one sandbox", async () => {
    await box!.files.write("/workspace/a/.keep", "");
    await box!.files.write("/workspace/b/.keep", "");
    useProvider("boat", "/workspace/a");
    const first = await build({ provider: "boat", workDir: "/workspace/repo" });
    useProvider("boat", "/workspace/b");
    const second = await build({ provider: "boat", workDir: "/workspace/repo" });

    expect(await call(first, "start_process", { name: "dev", command: "serve" })).toMatch(/^OK /);
    expect(await call(second, "start_process", { name: "dev", command: "serve" })).toMatch(/^OK /);
    expect(await call(second, "stop_process", { name: "dev" })).toMatch(/^OK /);

    expect((await box!.processes()).filter((process) => process.status === "running")).toHaveLength(1);
    expect(await call(first, "process_logs", { name: "dev" })).toContain("up");
    expect(await call(first, "stop_process", { name: "dev" })).toMatch(/^OK /);

    for (const name of [`run_${"a".repeat(32)}`, "x".repeat(128)]) {
      expect(await call(first, "start_process", { name, command: "serve" })).toMatch(/^OK /);
      await call(second, "stop_process", { name });
      expect((await box!.processes()).filter((process) => process.status === "running")).toHaveLength(1);
      expect(await call(first, "stop_process", { name })).toMatch(/^OK /);
    }
  });

  it("keeps background process names apart between threads in one checkout", async () => {
    useProvider("boat");
    const first = await build({ provider: "boat", cacheKey: "thread-a", workDir: "/workspace/repo" });
    const second = await build({ provider: "boat", cacheKey: "thread-b", workDir: "/workspace/repo" });

    expect(await call(first, "start_process", { name: "dev", command: "serve" })).toMatch(/^OK /);
    expect(await call(second, "start_process", { name: "dev", command: "serve" })).toMatch(/^OK /);
    expect(await call(second, "stop_process", { name: "dev" })).toMatch(/^OK /);
    expect((await box!.processes()).filter((process) => process.status === "running")).toHaveLength(1);
    expect(await call(first, "stop_process", { name: "dev" })).toMatch(/^OK /);
  });

  it("reads a background process whose name looks like an output replay", async () => {
    useProvider("boat");
    const tools = await build({ provider: "boat", workDir: "/workspace/repo" });
    const name = `run_${"b".repeat(32)}`;

    expect(await call(tools, "start_process", { name, command: "serve" })).toMatch(/^OK /);
    expect(await call(tools, "process_logs", { name })).toContain("up");
    expect(await call(tools, "stop_process", { name })).toMatch(/^OK /);
  });

  it("never maps a short name onto a hashed long one", async () => {
    useProvider("boat");
    const tools = await build({ provider: "boat", workDir: "/workspace/repo" });
    const long = "x".repeat(128);
    const lookalike = `h${createHash("sha256").update(long).digest("hex").slice(0, 32)}`;

    expect(await call(tools, "start_process", { name: long, command: "serve" })).toMatch(/^OK /);
    await call(tools, "stop_process", { name: lookalike });
    expect((await box!.processes()).filter((process) => process.status === "running")).toHaveLength(1);
    expect(await call(tools, "stop_process", { name: long })).toMatch(/^OK /);
  });

  it("applies parallel edits to one file in turn, across tool sets", async () => {
    useProvider("boat", "repo");
    await box!.files.write("/workspace/repo/a.ts", "one\ntwo\nthree\n");
    const tools = await build({ provider: "boat", workDir: "/workspace/repo" });
    const subAgentTools = await build({ provider: "boat", cacheKey: "sub-agent", workDir: "/workspace/repo" });

    const results = await Promise.all([
      call(tools, "edit_file", { path: "a.ts", find: "one", replace: "ONE" }),
      call(tools, "edit_file", { path: "/workspace/repo/a.ts", find: "two", replace: "TWO" }),
      call(subAgentTools, "edit_file", { path: "a.ts", find: "three", replace: "THREE" }),
    ]);

    expect(results.every((result) => result.startsWith("OK "))).toBe(true);
    expect(await box!.files.read("/workspace/repo/a.ts")).toBe("ONE\nTWO\nTHREE\n");
  });
});
