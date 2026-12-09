import { it } from "@effect/vitest";
import type { UIMessageChunk } from "ai";
import { Effect } from "effect";
import { describe, expect } from "vite-plus/test";

import type { SandboxHandle, SdkSandboxHandle } from "../sandbox/handle";
import { memorySession, promptText, scriptedModel } from "../test/model";
import { fakeHandle, fakeSession, sandboxesWithSession } from "../test/sandboxes";
import { emptyUsage, type LoopUsage } from "./loop";
import { subAgentTool, type SubAgentTranscript } from "./sub-agent";

const gitOutput: Record<string, string> = {
  "rev-parse": "abc123\n",
  add: "",
  diff: "src/app.ts\n",
  apply: "",
};

const box = async (log: string[], name: string) => (await memorySession({
  handlers: {
    set: () => 0,
    rm: () => 0,
    patch: () => 0,
    git: ({ args, stdout }) => {
      const command = args[0] ?? "";
      log.push(`${name}:git ${command}`);
      stdout(gitOutput[command] ?? "");
      return 0;
    },
  },
})).sdk;

describe("subAgentTool", () => {
  it.effect("runs a read-only helper on the same machine and reports what it used", () => Effect.gen(function* () {
    const log: string[] = [];
    const parent = fakeSession(yield* Effect.promise(() => box(log, "parent")), { workDir: "/workspace" });
    const model = scriptedModel({ text: "The handler is in src/app.ts." });
    const used: LoopUsage = emptyUsage();
    const tool = subAgentTool({ session: parent, model: { model }, onUsage: (usage) => Object.assign(used, usage) });

    const reply = yield* tool.call({ description: "Find the handler", prompt: "Where is the request handler?" });
    expect(reply).toBe("The handler is in src/app.ts.");
    expect(promptText(model, 0)).toContain("read-only helper");
    expect(promptText(model, 0)).toContain("Task: Find the handler");
    expect(model.doStreamCalls[0]?.tools?.map((tool) => tool.name)).not.toContain("write_file");
    expect(used.modelCalls).toBe(1);
  }).pipe(Effect.provide(sandboxesWithSession(fakeSession({})))));

  it.effect("streams the helper's work live and saves its transcript under the tool call", () => Effect.gen(function* () {
    const session = fakeSession(yield* Effect.promise(() => box([], "parent")), { workDir: "/workspace" });
    const model = scriptedModel(
      { tool: "read_file", id: "call-1", input: { path: "src/app.ts" } },
      { text: "The handler is in src/app.ts." },
    );
    const streamed: Array<{ toolCallId: string; chunks: UIMessageChunk[] }> = [];
    const saved: SubAgentTranscript[] = [];
    const tool = subAgentTool({
      session,
      model: { model },
      watch: {
        stream: (toolCallId, chunks) => Effect.promise(async () => {
          const received: UIMessageChunk[] = [];
          streamed.push({ toolCallId, chunks: received });
          for await (const chunk of chunks) received.push(chunk);
        }),
        save: (transcript) => Effect.sync(() => void saved.push({ ...transcript, parts: structuredClone(transcript.parts) })),
      },
    });

    const reply = yield* tool.call({ description: "Find the handler", prompt: "Where is the request handler?" }, { toolCallId: "helper-1" });

    expect(reply).toBe("The handler is in src/app.ts.");
    expect(streamed.map((entry) => entry.toolCallId)).toEqual(["helper-1"]);
    const types = streamed[0]!.chunks.map((chunk) => chunk.type);
    expect(types[0]).toBe("start");
    expect(types.at(-1)).toBe("finish");
    expect(types).toEqual(expect.arrayContaining(["tool-input-available", "tool-output-available", "text-delta"]));
    expect(saved[0]).toMatchObject({ toolCallId: "helper-1", description: "Find the handler", status: "running", parts: [] });
    const final = saved.at(-1);
    expect(final?.status).toBe("completed");
    expect(final?.parts.map((part) => part.type)).toEqual(["step-start", "tool-read_file", "step-start", "text"]);
    expect(final?.parts.at(-1)).toMatchObject({ type: "text", text: "The handler is in src/app.ts.", state: "done" });
  }).pipe(Effect.provide(sandboxesWithSession(fakeSession({})))));

  it.effect("marks a helper that fails as failed and still closes its live stream", () => Effect.gen(function* () {
    const session = fakeSession(yield* Effect.promise(() => box([], "parent")), { workDir: "/workspace" });
    const model = scriptedModel({ error: new Error("provider is down") });
    const closed: string[] = [];
    const saved: SubAgentTranscript[] = [];
    const tool = subAgentTool({
      session,
      model: { model },
      watch: {
        stream: (toolCallId, chunks) => Effect.promise(async () => {
          const types: string[] = [];
          for await (const chunk of chunks) types.push(chunk.type);
          closed.push(`${toolCallId}:${types.at(-1)}`);
        }),
        save: (transcript) => Effect.sync(() => void saved.push(transcript)),
      },
    });

    const exit = yield* Effect.exit(tool.call({ description: "Look", prompt: "Look around." }, { toolCallId: "helper-2" }));

    expect(exit._tag).toBe("Failure");
    expect(closed).toEqual(["helper-2:finish"]);
    expect(saved.at(-1)?.status).toBe("failed");
  }).pipe(Effect.provide(sandboxesWithSession(fakeSession({})))));

  it.effect("runs a writer on a fork, applies its changes to the parent, and deletes the fork", () => {
    const log: string[] = [];
    const deleted: string[] = [];
    return Effect.gen(function* () {
      const forkSdk = yield* Effect.promise(() => box(log, "fork"));
      const parent = fakeSession({
        run: async (command: string) => {
          log.push(command.includes("git apply") ? "parent:apply" : "parent:run");
          return { exitCode: 0, stdout: "", stderr: "", output: "" };
        },
        files: { write: async (path: string) => void log.push(`parent:write ${path}`) },
      } as unknown as SdkSandboxHandle, { workDir: "/workspace", handle: fakeHandle({ id: "parent-1" }) });
      const fork: SandboxHandle = fakeHandle({ id: "fork-1", attach: Effect.succeed(forkSdk) });
      const model = scriptedModel(
        { tool: "write_file", id: "call-1", input: { path: "src/app.ts", content: "fixed\n" } },
        { text: "Changed src/app.ts." },
      );
      const tool = subAgentTool({ session: parent, model: { model } });

      const reply = yield* tool.call({ description: "Fix the handler", prompt: "Fix it in src/app.ts.", access: "write" }).pipe(
        Effect.provide(sandboxesWithSession(parent, {
          fork: () => Effect.succeed(fork),
          delete: (sandboxId) => Effect.sync(() => void deleted.push(sandboxId)),
        })),
      );
      expect(reply).toContain("Applied the sub-agent's changes to your workspace: src/app.ts.");
      expect(reply).toContain("Changed src/app.ts.");
      expect(new TextDecoder().decode(yield* Effect.promise(() => forkSdk.files.read("/workspace/src/app.ts", { as: "bytes" })))).toBe("fixed\n");
      expect(promptText(model, 0)).toContain("your own copy of another agent's machine");
      expect(log).toEqual(expect.arrayContaining(["fork:git rev-parse", "parent:write /tmp/autopr-sub-agent-fork-1.patch", "parent:apply"]));
      expect(deleted).toEqual(["fork-1"]);
    });
  });
});
