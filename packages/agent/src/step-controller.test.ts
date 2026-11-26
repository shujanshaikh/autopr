import type { StepResult, ToolSet } from "ai";
import { describe, expect, it, vi } from "vite-plus/test";

import { createAgentStepController, detectRepeatedToolLoop } from "./step-controller";

function toolStep(options: {
  toolName?: string;
  input?: unknown;
  output?: unknown;
  error?: string;
}) {
  const toolName = options.toolName ?? "bash";
  const toolCallId = crypto.randomUUID();
  const content = options.error
    ? [{ type: "tool-error", toolCallId, toolName, input: options.input, error: options.error }]
    : [{ type: "tool-result", toolCallId, toolName, input: options.input, output: options.output }];
  return {
    toolCalls: [{ type: "tool-call", toolCallId, toolName, input: options.input }],
    toolResults: options.error
      ? []
      : [{ type: "tool-result", toolCallId, toolName, input: options.input, output: options.output }],
    content,
  } as unknown as StepResult<ToolSet>;
}

describe("agent step controller", () => {
  it("detects repeated failed calls but not a changed recovery attempt", () => {
    const repeated = Array.from({ length: 3 }, () => toolStep({
      input: { command: "pnpm test" },
      output: { details: { exitCode: 1 } },
    }));

    expect(detectRepeatedToolLoop(repeated)).toEqual({
      kind: "repeated_failure",
      toolNames: ["bash"],
      repetitions: 3,
    });
    expect(detectRepeatedToolLoop([
      ...repeated.slice(0, 2),
      toolStep({ input: { command: "pnpm test -- --runInBand" }, output: { details: { exitCode: 1 } } }),
    ])).toBeUndefined();
  });

  it("treats structured tool detail errors as failures", () => {
    const repeated = Array.from({ length: 3 }, () => toolStep({
      toolName: "find",
      input: { pattern: "agent" },
      output: { content: "search failed", details: { error: "grep failed" } },
    }));

    expect(detectRepeatedToolLoop(repeated)).toMatchObject({
      kind: "repeated_failure",
      toolNames: ["find"],
    });
  });

  it("detects unchanged successful results only after the larger threshold", () => {
    const repeated = Array.from({ length: 5 }, () => toolStep({
      toolName: "process",
      input: { action: "poll", sessionId: "autopr-1", commandId: "cmd-1" },
      output: { status: "running", output: "still starting" },
    }));

    expect(detectRepeatedToolLoop(repeated.slice(0, 4))).toBeUndefined();
    expect(detectRepeatedToolLoop(repeated)).toMatchObject({
      kind: "repeated_result",
      repetitions: 5,
    });
  });

  it("reads Sandbox SDK failures and ignores their timings and replay names", () => {
    const failing = [1.2, 0.8, 3.1].map((seconds) => toolStep({
      toolName: "run",
      input: { command: "pnpm test" },
      output: { text: `FAILED exit=1 ${seconds}s cwd=/repo\noutput:\nboom` },
    }));
    expect(detectRepeatedToolLoop(failing)).toMatchObject({ kind: "repeated_failure", toolNames: ["run"] });

    const unchanged = [0.1, 0.2, 0.3, 0.4, 0.5].map((seconds, index) => toolStep({
      toolName: "run",
      input: { command: "cat big.log" },
      output: { text: `OK exit=0 ${seconds}s cwd=/repo\noutput:\nname=run_${String(index).repeat(32)} cursor=0 use=process_logs\nsame\n[900 bytes cut, use process_logs]` },
    }));
    expect(detectRepeatedToolLoop(unchanged)).toMatchObject({ kind: "repeated_result", repetitions: 5 });
    const distinct = [0, 1, 2, 3, 4].map((index) => toolStep({
      toolName: "run",
      input: { command: "./queue next" },
      output: { text: `OK exit=0 0.1s cwd=/repo\noutput:\njob run_${String(index).repeat(32)}` },
    }));
    expect(detectRepeatedToolLoop(distinct)).toBeUndefined();

    // Output that only looks like replay metadata is the command's own output.
    const lookalikes = [0, 1, 2, 3, 4].map((index) => toolStep({
      toolName: "run",
      input: { command: "./queue next" },
      output: { text: `OK exit=0 0.1s cwd=/repo\noutput:\nname=run_${String(index).repeat(32)} cursor=0 use=process_logs\nqueued` },
    }));
    expect(detectRepeatedToolLoop(lookalikes)).toBeUndefined();

    const pages = [0, 1, 2, 3, 4].map((index) => toolStep({
      toolName: "read_file",
      input: { path: "big.log" },
      output: { text: `OK 0.1s\noutput:\nsha=ab lines=9000 nextOffset=200\nname=read_${String(index).repeat(32)} cursor=0 use=process_logs\n1: same` },
    }));
    expect(detectRepeatedToolLoop(pages)).toMatchObject({ kind: "repeated_result" });
  });

  it("preserves compaction output and forces one tool-free recovery step", async () => {
    const compactedMessages = [{ role: "user" as const, content: "checkpoint" }];
    const basePrepare = vi.fn(async () => ({ messages: compactedMessages }));
    const onToolLoopDetected = vi.fn();
    const prepare = createAgentStepController({
      prepareStep: basePrepare,
      onToolLoopDetected,
    });
    const steps = Array.from({ length: 3 }, () => toolStep({
      input: { command: "pnpm test" },
      error: "command failed",
    }));

    const result = await prepare({
      messages: [{ role: "user", content: "fix it" }],
      initialMessages: [{ role: "user", content: "fix it" }],
      responseMessages: [],
      model: "test-model" as never,
      steps,
      stepNumber: 3,
      instructions: undefined,
      initialInstructions: undefined,
      toolsContext: {},
      runtimeContext: {},
    });

    expect(basePrepare).toHaveBeenCalledOnce();
    expect(result?.toolChoice).toBe("none");
    expect(result?.activeTools).toEqual([]);
    expect(result?.messages?.[0]).toEqual(compactedMessages[0]);
    expect(String(result?.messages?.at(-1)?.content)).toContain("repeated_tool_loop");
    expect(onToolLoopDetected).toHaveBeenCalledWith(expect.objectContaining({ kind: "repeated_failure" }));
  });
});
