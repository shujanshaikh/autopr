import { describe, expect, it } from "vite-plus/test";

import { harnessRunMetrics } from "./harness-metrics";
import type { AgentTaskOptions } from "./trigger-agent-contract";

describe("harnessRunMetrics", () => {
  it("counts what the harness's tool rows show, and marks a run started on a failing pull request as a fix", () => {
    const options = {
      startedAt: 1_000,
      harness: { provider: "claude-code", model: "opus-5-5", reasoningEffort: "high" },
      pullRequestCi: { state: "open", number: 7, headSha: "abc", checks: { failed: 1 } },
    } as unknown as AgentTaskOptions;
    const parts = [
      { type: "tool-read", toolCallId: "1", state: "output-available", input: {}, output: {} },
      { type: "tool-edit", toolCallId: "2", state: "output-error", input: {}, errorText: "no match" },
      { type: "tool-write", toolCallId: "3", state: "output-available", input: {}, output: {} },
      { type: "text", text: "Done." },
    ] as never;
    expect(harnessRunMetrics(options, parts, 4_000)).toEqual([{
      role: "builder",
      provider: "claude-code",
      modelId: "opus-5-5",
      reasoningEffort: "high",
      durationMs: 4_000,
      modelCalls: 4,
      inputTokens: 0,
      outputTokens: 0,
      fileReads: 1,
      fileEdits: 2,
      toolErrors: 1,
      ciFix: { pullRequestNumber: 7, headSha: "abc", startedAt: 1_000 },
    }]);
  });
});
