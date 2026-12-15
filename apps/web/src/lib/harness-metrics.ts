import type { AgentRunMetric } from "@autopr/backend/convex/lib/modelScorecard";
import { isMachineToolOutput } from "@autopr/shared/deferred-tool-content";
import type { UIMessage } from "ai";

import type { AgentTaskOptions } from "#/lib/trigger-agent-contract";

type Part = UIMessage["parts"][number];

const isTool = (part: Part) => part.type === "dynamic-tool" || part.type.startsWith("tool-");

const failed = (part: Part) =>
  isTool(part) && "state" in part && (part.state === "output-error" || ("output" in part && isMachineToolOutput(part.output) && !part.output.ok));

const FILE_EDITS: ReadonlySet<string> = new Set(["tool-edit", "tool-write", "tool-apply_patch"]);

export interface TurnTotals {
  readonly durationMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export function turnRunMetrics(options: AgentTaskOptions, parts: readonly Part[], totals: TurnTotals): AgentRunMetric[] {
  const ci = options.pullRequestCi;
  const model = {
    provider: options.model.provider,
    modelId: options.model.modelId,
    ...(options.model.reasoningEffort ? { reasoningEffort: options.model.reasoningEffort } : {}),
  };
  return [
    {
      role: "builder",
      ...model,
      durationMs: totals.durationMs,
      modelCalls: Math.max(1, parts.filter((part) => part.type === "step-start").length),
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      fileReads: parts.filter((part) => part.type === "tool-read").length,
      fileEdits: parts.filter((part) => FILE_EDITS.has(part.type)).length,
      toolErrors: parts.filter(failed).length,
      ...(ci?.state === "open" && ci.checks.failed > 0
        ? { ciFix: { pullRequestNumber: ci.number, headSha: ci.headSha, startedAt: options.startedAt } }
        : {}),
    },
  ];
}
