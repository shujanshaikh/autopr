import type { AgentRunMetric } from "@autopr/backend/convex/lib/modelScorecard";
import type { UIMessage } from "ai";

import type { AgentTaskOptions } from "#/lib/trigger-agent-contract";

type Part = UIMessage["parts"][number];

const isTool = (part: Part) => part.type === "dynamic-tool" || part.type.startsWith("tool-");

export interface ModelUsage {
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export function harnessRunMetrics(
  options: AgentTaskOptions,
  parts: readonly Part[],
  durationMs: number,
  usage?: ModelUsage,
): AgentRunMetric[] {
  const ci = options.pullRequestCi;
  return [{
    role: "builder",
    provider: options.harness.provider,
    modelId: options.harness.model ?? "default",
    ...(options.harness.reasoningEffort ? { reasoningEffort: options.harness.reasoningEffort } : {}),
    durationMs,
    modelCalls: usage?.requests || Math.max(1, parts.length),
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    fileReads: parts.filter((part) => part.type === "tool-read").length,
    fileEdits: parts.filter((part) => part.type === "tool-edit" || part.type === "tool-write").length,
    toolErrors: parts.filter((part) => isTool(part) && "state" in part && part.state === "output-error").length,
    ...(ci?.state === "open" && ci.checks.failed > 0
      ? { ciFix: { pullRequestNumber: ci.number, headSha: ci.headSha, startedAt: options.startedAt } }
      : {}),
  }];
}
