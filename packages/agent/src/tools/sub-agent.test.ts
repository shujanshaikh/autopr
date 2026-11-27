import { assert, describe, expect, it } from "@effect/vitest";
import type { ToolExecutionOptions } from "ai";
import { Deferred, Effect, Fiber } from "effect";
import { vi } from "vite-plus/test";

import { makeSubAgentTool, SubAgentError, subAgentInputSchema, subAgentRunner, type SubAgentRunResult } from "./sub-agent";

const executionOptions: ToolExecutionOptions<Record<string, never>> = { toolCallId: "sub-agent-1", messages: [], context: {} };
type Output = { content: string; details: Record<string, unknown> };

const executeWith = (tool: Effect.Success<ReturnType<typeof makeSubAgentTool>>) =>
  (input: { description: string; prompt: string }, options = executionOptions) =>
    Effect.promise(() => Promise.resolve(tool.execute!(input, options) as PromiseLike<Output>));

describe("sub-agent tool", () => {
  it.effect("runs an isolated task and returns a bounded parent-facing result", () => Effect.gen(function* () {
    const run = vi.fn(() => Effect.succeed({ output: "Changed packages/agent/src/example.ts\nValidation passed.", stepCount: 3 }));
    const execute = executeWith(yield* makeSubAgentTool({ run }));

    const result = yield* execute({ description: "Update parser", prompt: "Update only the parser implementation." });

    expect(run).toHaveBeenCalledWith({ description: "Update parser", prompt: "Update only the parser implementation." });
    expect(result.content).toContain("Sub-agent completed: Update parser");
    expect(result.content).toContain("Validation passed.");
    expect(result.details).toMatchObject({ description: "Update parser", status: "completed", stepCount: 3, truncated: false });
  }));

  it.effect("reports a sub-agent that ended without text", () => Effect.gen(function* () {
    const execute = executeWith(yield* makeSubAgentTool({ run: () => Effect.succeed({ output: "  \n", stepCount: 2 }) }));

    const result = yield* execute({ description: "Check", prompt: "Check something" });

    expect(result.content).toBe("Sub-agent completed: Check\n\nThe sub-agent completed without a text response.");
    expect(result.details.output).toBe("The sub-agent completed without a text response.");
  }));

  it.effect("rejects work above the concurrency limit and releases slots on completion", () => Effect.gen(function* () {
    const release = yield* Deferred.make<SubAgentRunResult>();
    const run = vi.fn(() => Deferred.await(release));
    const tool = yield* makeSubAgentTool({ run });
    const start = (index: number) =>
      Effect.promise(() => Promise.resolve(tool.execute!({ description: `Task ${index}`, prompt: `Task ${index}` }, executionOptions))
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
    expect(validate({ description: "  Update parser  ", prompt: " Do it. " }).value).toEqual({ description: "Update parser", prompt: "Do it." });
    expect(validate({ description: "", prompt: "Do it." }).issues).toBeDefined();
    const schema = JSON.stringify(subAgentInputSchema["~standard"].jsonSchema.input({ target: "draft-07" }));
    expect(schema).toContain("A short, specific label for the delegated task.");
    expect(schema).toContain('"maxLength":120');
  });
});

describe("subAgentRunner", () => {
  it.effect("passes an abort signal that fires when the call is interrupted", () => Effect.gen(function* () {
    let signal: AbortSignal | undefined;
    const run = subAgentRunner(async (task) => {
      signal = task.abortSignal;
      return await new Promise<never>(() => undefined);
    });

    const fiber = yield* Effect.forkChild(run({ description: "Wait", prompt: "Wait forever" }));
    yield* Effect.promise(() => vi.waitFor(() => expect(signal).toBeDefined()));
    yield* Fiber.interrupt(fiber);

    assert.isTrue(signal!.aborted);
  }));

  it.effect("keeps the runner's failure message", () => Effect.gen(function* () {
    const error = yield* Effect.flip(subAgentRunner(async () => {
      throw new Error("model unavailable");
    })({ description: "Fail", prompt: "Fail" }));
    assert.instanceOf(error, SubAgentError);
    assert.strictEqual(error.message, "model unavailable");
  }));
});
