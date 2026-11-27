import { describe, expect, it } from "vite-plus/test";

import { createAgentRunMetrics, createAssistantUsageMetadata } from "./agent-usage";

describe("createAssistantUsageMetadata", () => {
  it("adds sub-agent usage without replacing the parent context usage", () => {
    const metadata = createAssistantUsageMetadata(
      [{
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          totalTokens: 120,
          inputTokenDetails: { cacheReadTokens: 40 },
        },
      }],
      "gpt-5.5",
      1_000,
      6_000,
      [{
        role: "subAgent",
        modelId: "gpt-5.4-mini",
        step: {
          usage: {
            inputTokens: 60,
            outputTokens: 15,
            totalTokens: 75,
            inputTokenDetails: { cacheReadTokens: 10 },
          },
        },
      }],
    );

    expect(metadata.usage).toMatchObject({
      inputTokens: 160,
      outputTokens: 35,
      totalTokens: 195,
      cachedInputTokens: 50,
    });
    expect(metadata.contextUsage).toMatchObject({
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      cachedInputTokens: 40,
    });
    expect(metadata.usage.cost.total).toBeCloseTo(0.00102575);
    expect(metadata.run).toEqual({
      startedAt: 1_000,
      completedAt: 6_000,
      durationSeconds: 5,
    });
  });

  it("counts steps, reasoning tokens, and tool calls and errors across the run tree", () => {
    const metadata = createAssistantUsageMetadata(
      [
        {
          usage: { inputTokens: 10, outputTokens: 5, outputTokenDetails: { reasoningTokens: 3 } },
          content: [
            { type: "reasoning" },
            { type: "tool-call", toolName: "read" },
            { type: "tool-call", toolName: "bash" },
            { type: "tool-result", toolName: "read" },
            { type: "tool-error", toolName: "bash" },
            { type: "tool-call", toolName: "run" },
            { type: "tool-result", toolName: "run", output: { text: "FAILED exit=1 0.2s\noutput:\nboom" } },
            { type: "tool-call", toolName: "run" },
            { type: "tool-result", toolName: "run", output: { text: "OK exit=0 0.1s\noutput:\nok" } },
          ],
        },
        { usage: { inputTokens: 20, outputTokens: 4 }, content: [{ type: "text" }] },
      ],
      "gpt-5.5",
      0,
      0,
      [{
        role: "subAgent",
        modelId: "gpt-5.5",
        step: {
          usage: { inputTokens: 5, outputTokens: 1, outputTokenDetails: { reasoningTokens: 1 } },
          content: [{ type: "tool-call", toolName: "read" }],
        },
      }, {
        role: "planner",
        modelId: "gpt-5.5",
        step: { usage: { inputTokens: 7, outputTokens: 2 }, content: [{ type: "tool-call", toolName: "submit_plan" }] },
      }],
    );

    expect(metadata.steps).toEqual({ parent: 2, subAgent: 1, planner: 1 });
    expect(metadata.usage.inputTokens).toBe(42);
    expect(metadata.usage.reasoningTokens).toBe(4);
    expect(metadata.tools).toEqual({
      read: { calls: 2, errors: 0 },
      bash: { calls: 1, errors: 1 },
      run: { calls: 2, errors: 1 },
      submit_plan: { calls: 1, errors: 0 },
    });
  });
});

describe("createAgentRunMetrics", () => {
  it("records one row per role that ran, with reads, edits, and tool errors", () => {
    const model = { provider: "openai-codex" as const, modelId: "gpt-5.5", reasoningEffort: "high" as const };
    const metrics = createAgentRunMetrics([
      { role: "planner", model, durationMs: 1_200.4, steps: [{ usage: { inputTokens: 50, outputTokens: 5 }, content: [{ type: "tool-call", toolName: "read_file" }] }] },
      {
        role: "builder",
        model,
        durationMs: 9_000,
        ciFix: { pullRequestNumber: 7, headSha: "abc", startedAt: 1 },
        steps: [
          {
            usage: { inputTokens: 100, outputTokens: 10 },
            content: [
              { type: "tool-call", toolName: "read_file" },
              { type: "tool-call", toolName: "read_file" },
              { type: "tool-call", toolName: "edit_file" },
              { type: "tool-call", toolName: "run" },
              { type: "tool-result", toolName: "run", output: { text: "FAILED exit=1 0.2s\noutput:\nboom" } },
            ],
          },
          { usage: { inputTokens: 200, outputTokens: 20 }, content: [{ type: "tool-call", toolName: "write_file" }] },
        ],
      },
      { role: "subAgent", model, durationMs: 0, steps: [] },
    ]);

    expect(metrics).toEqual([
      {
        role: "planner", provider: "openai-codex", modelId: "gpt-5.5", reasoningEffort: "high", durationMs: 1_200,
        modelCalls: 1, inputTokens: 50, outputTokens: 5, fileReads: 1, fileEdits: 0, toolErrors: 0,
      },
      {
        role: "builder", provider: "openai-codex", modelId: "gpt-5.5", reasoningEffort: "high", durationMs: 9_000,
        modelCalls: 2, inputTokens: 300, outputTokens: 30, fileReads: 2, fileEdits: 2, toolErrors: 1, ciFix: { pullRequestNumber: 7, headSha: "abc", startedAt: 1 },
      },
    ]);
  });
});
