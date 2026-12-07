import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vite-plus/test";

import type { SandboxHandle, SdkSandboxHandle } from "../sandbox/handle";
import { memorySession, promptText, scriptedModel } from "../test/model";
import { fakeHandle, fakeSession, sandboxesWithSession } from "../test/sandboxes";
import { emptyUsage, type LoopUsage } from "./loop";
import { subAgentTool } from "./sub-agent";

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
    expect(model.doGenerateCalls[0]?.tools?.map((tool) => tool.name)).not.toContain("write_file");
    expect(used.modelCalls).toBe(1);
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
