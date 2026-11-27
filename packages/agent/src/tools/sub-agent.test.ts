import { describe, expect, it, vi } from "vite-plus/test";

import { createSubAgentTool } from "./sub-agent";

const executionOptions = {
  toolCallId: "sub-agent-1",
  messages: [],
  context: {},
};

describe("sub-agent tool", () => {
  it("runs an isolated task and returns a bounded parent-facing result", async () => {
    const abortController = new AbortController();
    const run = vi.fn().mockResolvedValue({
      output: "Changed packages/agent/src/example.ts\nValidation passed.",
      stepCount: 3,
    });
    const subAgent = createSubAgentTool({ run });
    if (!subAgent.execute) throw new Error("sub-agent tool is not executable");

    const result = await subAgent.execute(
      { description: "Update parser", prompt: "Update only the parser implementation." },
      { ...executionOptions, abortSignal: abortController.signal },
    ) as {
      content: string;
      details: Record<string, unknown>;
    };

    expect(run).toHaveBeenCalledWith({
      description: "Update parser",
      prompt: "Update only the parser implementation.",
      abortSignal: abortController.signal,
    });
    expect(result.content).toContain("Sub-agent completed: Update parser");
    expect(result.content).toContain("Validation passed.");
    expect(result.details).toMatchObject({
      description: "Update parser",
      status: "completed",
      stepCount: 3,
      truncated: false,
    });
  });

  it("reports a sub-agent that ended without text", async () => {
    const subAgent = createSubAgentTool({ run: vi.fn().mockResolvedValue({ output: "  \n", stepCount: 2 }) });
    if (!subAgent.execute) throw new Error("sub-agent tool is not executable");

    const result = await subAgent.execute(
      { description: "Check", prompt: "Check something" },
      executionOptions,
    ) as { content: string; details: Record<string, unknown> };

    expect(result.content).toBe("Sub-agent completed: Check\n\nThe sub-agent completed without a text response.");
    expect(result.details.output).toBe("The sub-agent completed without a text response.");
  });

  it("rejects work above the concurrency limit and releases slots on completion", async () => {
    const releases: Array<() => void> = [];
    const run = vi.fn(() => new Promise<{ output: string; stepCount: number }>((resolve) => {
      releases.push(() => resolve({ output: "done", stepCount: 1 }));
    }));
    const subAgent = createSubAgentTool({ run });
    if (!subAgent.execute) throw new Error("sub-agent tool is not executable");
    const execute = subAgent.execute;
    const start = async (index: number) => execute(
      { description: `Task ${index}`, prompt: `Task ${index}` },
      { ...executionOptions, toolCallId: `task-${index}` },
    );

    const running = [1, 2, 3, 4].map(start);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(4));

    await expect(start(5)).rejects.toThrow("at most 4 concurrent tasks");

    releases.splice(0).forEach((release) => release());
    await Promise.all(running);

    const next = start(6);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(5));
    releases.splice(0).forEach((release) => release());
    await expect(next).resolves.toMatchObject({
      details: { status: "completed" },
    });
  });
});
