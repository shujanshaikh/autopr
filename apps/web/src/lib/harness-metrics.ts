import type { LoopUsage } from "@autopr/agent";
import type { AgentRunMetric } from "@autopr/backend/convex/lib/modelScorecard";
import type { UIMessage } from "ai";

import type { AgentTaskOptions } from "#/lib/trigger-agent-contract";

type Part = UIMessage["parts"][number];

const isTool = (part: Part) => part.type === "dynamic-tool" || part.type.startsWith("tool-");

export interface TurnTotals {
  readonly durationMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly helpers: { readonly usage: LoopUsage; readonly durationMs: number };
}

export function turnRunMetrics(options: AgentTaskOptions, parts: readonly Part[], totals: TurnTotals): AgentRunMetric[] {
  const ci = options.pullRequestCi;
  const model = {
    provider: options.model.provider,
    modelId: options.model.modelId,
    ...(options.model.reasoningEffort ? { reasoningEffort: options.model.reasoningEffort } : {}),
  };
  const helpers = totals.helpers.usage;
  return [
    {
      role: "builder",
      ...model,
      durationMs: totals.durationMs,
      modelCalls: Math.max(1, parts.filter((part) => part.type === "step-start").length),
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      fileReads: parts.filter((part) => part.type === "tool-read_file").length,
      fileEdits: parts.filter((part) => part.type === "tool-edit_file" || part.type === "tool-write_file" || part.type === "tool-apply_patch").length,
      toolErrors: parts.filter((part) => isTool(part) && "state" in part && part.state === "output-error").length,
      ...(ci?.state === "open" && ci.checks.failed > 0
        ? { ciFix: { pullRequestNumber: ci.number, headSha: ci.headSha, startedAt: options.startedAt } }
        : {}),
    },
    ...(helpers.modelCalls > 0
      ? [{
          role: "subAgent" as const,
          ...model,
          durationMs: totals.helpers.durationMs,
          modelCalls: helpers.modelCalls,
          inputTokens: helpers.inputTokens,
          outputTokens: helpers.outputTokens,
          fileReads: 0,
          fileEdits: 0,
          toolErrors: 0,
        }]
      : []),
  ];
}
