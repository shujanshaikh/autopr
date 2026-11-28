import { assert, describe, expect, it } from "@effect/vitest";
import type { ToolExecutionOptions } from "ai";
import { Deferred, Effect, Fiber, Option, Semaphore } from "effect";
import { vi } from "vite-plus/test";

import type { SandboxHandle, SandboxSession, SdkSandboxHandle } from "../sandbox/handle";
import { fakeHandle, fakeSession, sandboxesWithSession } from "../test/sandboxes";
import {
  makeSubAgentTool,
  runOnForkedMachine,
  SubAgentError,
  subAgentInputSchema,
  type SubAgentInput,
  type SubAgentRunResult,
} from "./sub-agent";

const executionOptions: ToolExecutionOptions<Record<string, never>> = { toolCallId: "sub-agent-1", messages: [], context: {} };
type Output = { content: string; details: Record<string, unknown> };

const executeWith = (tool: Effect.Success<ReturnType<typeof makeSubAgentTool>>) =>
  (input: SubAgentInput, options = executionOptions) =>
    Effect.promise(() => Promise.resolve(tool.execute!(input, options) as PromiseLike<Output>));

describe("sub-agent tool", () => {
  it.effect("runs an isolated task and returns a bounded parent-facing result", () => Effect.gen(function* () {
    const run = vi.fn(() => Effect.succeed({ output: "Changed packages/agent/src/example.ts\nValidation passed.", stepCount: 3 }));
    const execute = executeWith(yield* makeSubAgentTool({ run }));

    const result = yield* execute({ description: "Update parser", prompt: "Update only the parser implementation.", access: "write" as const });

    expect(run).toHaveBeenCalledWith({ description: "Update parser", prompt: "Update only the parser implementation.", access: "write" as const });
    expect(result.content).toContain("Sub-agent completed: Update parser");
    expect(result.content).toContain("Validation passed.");
    expect(result.details).toMatchObject({ description: "Update parser", status: "completed", stepCount: 3, truncated: false });
  }));

  it.effect("reports a sub-agent that ended without text", () => Effect.gen(function* () {
    const execute = executeWith(yield* makeSubAgentTool({ run: () => Effect.succeed({ output: "  \n", stepCount: 2 }) }));

    const result = yield* execute({ description: "Check", prompt: "Check something", access: "read" });

    expect(result.content).toBe("Sub-agent completed: Check\n\nThe sub-agent completed without a text response.");
    expect(result.details.output).toBe("The sub-agent completed without a text response.");
  }));

  it.effect("rejects work above the concurrency limit and releases slots on completion", () => Effect.gen(function* () {
    const release = yield* Deferred.make<SubAgentRunResult>();
    const run = vi.fn(() => Deferred.await(release));
    const tool = yield* makeSubAgentTool({ run });
    const start = (index: number) =>
      Effect.promise(() => Promise.resolve(tool.execute!({ description: `Task ${index}`, prompt: `Task ${index}`, access: "read" }, executionOptions))
        .then(() => "completed", (error: Error) => error.message));

    const running = yield* Effect.forEach([1, 2, 3, 4], (index) => Effect.forkChild(start(index)));
    yield* Effect.promise(() => vi.waitFor(() => expect(run).toHaveBeenCalledTimes(4)));
    expect(yield* start(5)).toContain("at most 4 concurrent tasks");

    yield* Deferred.succeed(release, { output: "done", stepCount: 1 });
    assert.deepStrictEqual(yield* Fiber.joinAll(running), ["completed", "completed", "completed", "completed"]);
    expect(yield* start(6)).toBe("completed");
  }));

  it("trims and bounds the model's task before running it", () => {
    const validate = (value: unknown) => subAgentInputSchema["~standard"].validate(value) as { value?: unknown; issues?: unknown };
    expect(validate({ description: "  Update parser  ", prompt: " Do it. " }).value).toEqual({ description: "Update parser", prompt: "Do it.", access: "read" });
    expect(validate({ description: "Fix", prompt: "Do it.", access: "write" }).value).toMatchObject({ access: "write" });
    expect(validate({ description: "Fix", prompt: "Do it.", access: "admin" }).issues).toBeDefined();
    expect(validate({ description: "", prompt: "Do it." }).issues).toBeDefined();
    const schema = JSON.stringify(subAgentInputSchema["~standard"].jsonSchema.input({ target: "draft-07" }));
    expect(schema).toContain("A short, specific label for the delegated task.");
    expect(schema).toContain('"maxLength":120');
    expect(schema).toContain('"enum":["read","write"]');
  });

  it.effect("tells the parent what happened to a writer's changes", () => Effect.gen(function* () {
    const execute = (changes: SubAgentRunResult["changes"]) => Effect.gen(function* () {
      const tool = yield* makeSubAgentTool({ run: () => Effect.succeed({ output: "done", stepCount: 1, changes }) });
      return (yield* executeWith(tool)({ description: "Fix", prompt: "Fix it", access: "write" })).content;
    });

    expect(yield* execute({ status: "applied", files: ["a.ts", "b.ts"] })).toContain("Applied the sub-agent's changes to your workspace: a.ts, b.ts.");
    expect(yield* execute({ status: "applied", files: [] })).toContain("The sub-agent made no file changes.");
    expect(yield* execute({ status: "conflict", files: ["a.ts"], patch: "/tmp/x.patch", output: "U a.ts" }))
      .toMatch(/did not apply cleanly to your workspace\. Files: a\.ts\.[\s\S]*patch is at \/tmp\/x\.patch\.[\s\S]*U a\.ts/);
    expect(yield* execute({ status: "shared" })).toContain("cannot fork machines, so the sub-agent edited your workspace directly");
  }));
});

type RunResult = { exitCode: number; stdout: string; stderr: string; output: string };
const exited = (exitCode: number, stdout = "") => ({ exitCode, stdout, stderr: "", output: stdout });

function machines(options: { apply?: RunResult; diff?: string; fork?: boolean } = {}) {
  const events: string[] = [];
  const patch = new Uint8Array([7, 8, 9]);
  const forkSdk = {
    run: vi.fn(async (command: string) => {
      if (command.includes("git rev-parse HEAD")) {
        events.push("fork:reset");
        return exited(0, "abc123\n");
      }
      events.push("fork:diff");
      return exited(0, options.diff ?? "src/a.ts\nassets/logo.png\n");
    }),
    files: { read: vi.fn(async () => patch) },
  };
  const parentSdk = {
    run: vi.fn(async (command: string) => {
      events.push("parent:apply");
      expect(command).toContain('GIT_INDEX_FILE="$index" git apply --3way');
      return options.apply ?? exited(0);
    }),
    files: { write: vi.fn(async (_path: string, _data: Uint8Array) => void events.push("parent:write")) },
  };
  const fork: SandboxHandle = fakeHandle({ id: "fork-1", attach: Effect.succeed(forkSdk as unknown as SdkSandboxHandle) });
  const parent = fakeSession(parentSdk as unknown as Partial<SdkSandboxHandle>, { handle: fakeHandle({ id: "parent-1" }) });
  const deleted: string[] = [];
  const layer = sandboxesWithSession(parent, {
    fork: () => Effect.sync(() => {
      events.push("fork");
      return options.fork === false ? Option.none() : Option.some(fork);
    }),
    delete: ({ sandboxId }) => Effect.sync(() => {
      events.push("delete");
      deleted.push(sandboxId);
    }),
  });
  return { events, patch, forkSdk, parentSdk, parent, deleted, layer };
}

const write = (parent: SandboxSession, run: (session: SandboxSession) => Effect.Effect<SubAgentRunResult, SubAgentError>) =>
  Effect.flatMap(Semaphore.make(1), (lock) => runOnForkedMachine(parent, lock, run));

describe("runOnForkedMachine", () => {
  it.effect("runs a writer on a clean fork, applies its diff to the parent, and deletes the fork", () => {
    const setup = machines();
    return Effect.gen(function* () {
      const result = yield* write(setup.parent, (session) => Effect.sync(() => {
        setup.events.push(`run:${session.sandbox.id}:${session.workDir}`);
        return { output: "done", stepCount: 2 };
      }));

      expect(result).toEqual({ output: "done", stepCount: 2, changes: { status: "applied", files: ["src/a.ts", "assets/logo.png"] } });
      expect(setup.events).toEqual([
        "fork", "fork:reset", "run:fork-1:/workspace/repo", "fork:diff", "parent:write", "parent:apply", "delete",
      ]);
      expect(setup.forkSdk.run.mock.calls[0]![0]).toContain("git reset -q --hard HEAD; git clean -fdq");
      expect(setup.forkSdk.run.mock.calls[1]![0]).toContain("git diff --cached --binary 'abc123' > '/tmp/autopr-sub-agent-fork-1.patch'");
      expect(setup.parentSdk.files.write).toHaveBeenCalledWith("/tmp/autopr-sub-agent-fork-1.patch", setup.patch);
      expect(setup.deleted).toEqual(["fork-1"]);
    }).pipe(Effect.provide(setup.layer));
  });

  it.effect("reports a patch that does not apply and still deletes the fork", () => {
    const setup = machines({ apply: { exitCode: 1, stdout: "", stderr: "", output: "error: patch failed: src/a.ts:3\nU src/a.ts" } });
    return Effect.gen(function* () {
      const result = yield* write(setup.parent, () => Effect.succeed({ output: "done", stepCount: 1 }));

      expect(result.changes).toEqual({
        status: "conflict",
        files: ["src/a.ts", "assets/logo.png"],
        patch: "/tmp/autopr-sub-agent-fork-1.patch",
        output: "error: patch failed: src/a.ts:3\nU src/a.ts",
      });
      expect(setup.deleted).toEqual(["fork-1"]);
    }).pipe(Effect.provide(setup.layer));
  });

  it.effect("skips the parent when the writer changed nothing", () => {
    const setup = machines({ diff: "" });
    return Effect.gen(function* () {
      const result = yield* write(setup.parent, () => Effect.succeed({ output: "nothing to do", stepCount: 1 }));

      expect(result.changes).toEqual({ status: "applied", files: [] });
      expect(setup.parentSdk.run).not.toHaveBeenCalled();
      expect(setup.deleted).toEqual(["fork-1"]);
    }).pipe(Effect.provide(setup.layer));
  });

  it.effect("deletes the fork when the writer fails or is interrupted", () => {
    const setup = machines();
    return Effect.gen(function* () {
      const failed = yield* Effect.flip(write(setup.parent, () => Effect.fail(new SubAgentError({ message: "model failed" }))));
      expect(failed.message).toBe("model failed");

      const started = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(write(setup.parent, () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))));
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);

      expect(setup.deleted).toEqual(["fork-1", "fork-1"]);
      expect(setup.parentSdk.run).not.toHaveBeenCalled();
    }).pipe(Effect.provide(setup.layer));
  });

  it.effect("falls back to the parent's machine when the provider cannot fork", () => {
    const setup = machines({ fork: false });
    return Effect.gen(function* () {
      const result = yield* write(setup.parent, (session) => Effect.sync(() => {
        setup.events.push(`run:${session.sandbox.id}`);
        return { output: "done", stepCount: 1 };
      }));

      expect(result.changes).toEqual({ status: "shared" });
      expect(setup.events).toEqual(["fork", "run:parent-1"]);
      expect(setup.deleted).toEqual([]);
    }).pipe(Effect.provide(setup.layer));
  });

  it.effect("applies parallel writers' patches one at a time", () => {
    const setup = machines();
    let applying = 0;
    let overlapped = false;
    setup.parentSdk.run.mockImplementation(async () => {
      applying += 1;
      overlapped ||= applying > 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      applying -= 1;
      return exited(0);
    });
    return Effect.gen(function* () {
      const lock = yield* Semaphore.make(1);
      yield* Effect.all([1, 2, 3].map(() =>
        runOnForkedMachine(setup.parent, lock, () => Effect.succeed({ output: "done", stepCount: 1 }))), { concurrency: "unbounded" });

      expect(setup.parentSdk.run).toHaveBeenCalledTimes(3);
      expect(overlapped).toBe(false);
    }).pipe(Effect.provide(setup.layer));
  });
});

