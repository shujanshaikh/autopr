import {
  addCodexUsageCosts,
  calculateCodexUsageCost,
  emptyCodexUsageCost,
  type CodexUsageCost,
} from "#/lib/codex-models";
import type { AgentRunMetric } from "@autopr/backend/convex/lib/modelScorecard";
import { parseSandboxToolText } from "@autopr/shared/sandbox-tool-parts";

export type AssistantTokenUsageMetadata = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  cost: CodexUsageCost;
};

export type AssistantToolUsageMetadata = Record<string, { calls: number; errors: number }>;

export interface AssistantUsageMetadata {
  usage: AssistantTokenUsageMetadata;
  contextUsage: AssistantTokenUsageMetadata;
  steps: {
    parent: number;
    subAgent: number;
    planner: number;
  };
  tools: AssistantToolUsageMetadata;
  run: {
    startedAt: number;
    completedAt: number;
    durationSeconds: number;
  };
}

export type AssistantUsageStep = {
  usage: Omit<Partial<AssistantTokenUsageMetadata>, "cost"> & {
    inputTokenDetails?: {
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
    };
    outputTokenDetails?: {
      reasoningTokens?: number;
    };
  };
  content?: ReadonlyArray<{ type: string; toolName?: string; output?: unknown }>;
};

export type AssistantUsageSource = {
  role: "subAgent" | "planner";
  modelId: string;
  step: AssistantUsageStep;
};

function emptyTokenUsage(): AssistantTokenUsageMetadata {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    cost: emptyCodexUsageCost(),
  };
}

function tokenUsageFromStep(step: AssistantUsageStep, modelId: string): AssistantTokenUsageMetadata {
  const cachedInputTokens =
    step.usage.inputTokenDetails?.cacheReadTokens ?? step.usage.cachedInputTokens ?? 0;
  const usage = {
    inputTokens: step.usage.inputTokens ?? 0,
    outputTokens: step.usage.outputTokens ?? 0,
    totalTokens: step.usage.totalTokens ?? 0,
    cachedInputTokens,
    cacheWriteTokens:
      step.usage.inputTokenDetails?.cacheWriteTokens ?? step.usage.cacheWriteTokens ?? 0,
    reasoningTokens:
      step.usage.outputTokenDetails?.reasoningTokens ?? step.usage.reasoningTokens ?? 0,
  };

  return {
    ...usage,
    cost: calculateCodexUsageCost(modelId, usage),
  };
}

function addTokenUsage(
  total: AssistantTokenUsageMetadata,
  usage: AssistantTokenUsageMetadata,
): AssistantTokenUsageMetadata {
  return {
    inputTokens: total.inputTokens + usage.inputTokens,
    outputTokens: total.outputTokens + usage.outputTokens,
    totalTokens: total.totalTokens + usage.totalTokens,
    cachedInputTokens: total.cachedInputTokens + usage.cachedInputTokens,
    cacheWriteTokens: total.cacheWriteTokens + usage.cacheWriteTokens,
    reasoningTokens: total.reasoningTokens + usage.reasoningTokens,
    cost: addCodexUsageCosts(total.cost, usage.cost),
  };
}

function countToolUsage(steps: readonly AssistantUsageStep[]): AssistantToolUsageMetadata {
  const tools: AssistantToolUsageMetadata = {};
  for (const part of steps.flatMap((step) => step.content ?? [])) {
    const failed = part.type === "tool-error"
      || part.type === "tool-result" && parseSandboxToolText(part.output)?.ok === false;
    if (!part.toolName || (part.type !== "tool-call" && !failed)) continue;
    const counts = tools[part.toolName] ??= { calls: 0, errors: 0 };
    if (part.type === "tool-call") counts.calls += 1;
    else counts.errors += 1;
  }
  return tools;
}

export function createAssistantUsageMetadata(
  steps: readonly AssistantUsageStep[],
  modelId: string,
  startedAt: number,
  completedAt = Date.now(),
  additionalUsageSteps: readonly AssistantUsageSource[] = [],
): AssistantUsageMetadata {
  const stepUsages = [
    ...steps.map((step) => tokenUsageFromStep(step, modelId)),
    ...additionalUsageSteps.map((source) =>
      tokenUsageFromStep(source.step, source.modelId)),
  ];
  const contextStep = steps.at(-1);

  return {
    usage: stepUsages.reduce(addTokenUsage, emptyTokenUsage()),
    contextUsage: contextStep
      ? tokenUsageFromStep(contextStep, modelId)
      : emptyTokenUsage(),
    steps: {
      parent: steps.length,
      subAgent: additionalUsageSteps.filter((source) => source.role === "subAgent").length,
      planner: additionalUsageSteps.filter((source) => source.role === "planner").length,
    },
    tools: countToolUsage([...steps, ...additionalUsageSteps.map((source) => source.step)]),
    run: {
      startedAt,
      completedAt,
      durationSeconds: Math.max(0, Math.round((completedAt - startedAt) / 1_000)),
    },
  };
}

export function usageLogAttributes(metadata: AssistantUsageMetadata) {
  const { usage } = metadata;
  return {
    inputTokens: usage.inputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    uncachedInputTokens: Math.max(0, usage.inputTokens - usage.cachedInputTokens),
    outputTokens: usage.outputTokens,
    reasoningTokens: usage.reasoningTokens,
    cacheHitRate: usage.inputTokens > 0 ? usage.cachedInputTokens / usage.inputTokens : 0,
    costTotal: usage.cost.total,
    parentSteps: metadata.steps.parent,
    subAgentSteps: metadata.steps.subAgent,
    plannerSteps: metadata.steps.planner,
    contextInputTokens: metadata.contextUsage.inputTokens,
    durationSeconds: metadata.run.durationSeconds,
    tools: JSON.stringify(metadata.tools),
  };
}

const FILE_EDIT_TOOLS = new Set(["write_file", "edit_file"]);

export type AgentRoleRun = {
  role: AgentRunMetric["role"];
  model: { provider: AgentRunMetric["provider"]; modelId: string; reasoningEffort?: AgentRunMetric["reasoningEffort"] };
  durationMs: number;
  steps: readonly AssistantUsageStep[];
  ciFixTurn?: boolean;
};

export function createAgentRunMetrics(runs: readonly AgentRoleRun[]): AgentRunMetric[] {
  return runs.flatMap(({ role, model, durationMs, steps, ciFixTurn }) => {
    if (steps.length === 0) return [];
    const calls = steps.flatMap((step) => step.content ?? []).filter((part) => part.type === "tool-call");
    const tokens = steps.map((step) => tokenUsageFromStep(step, model.modelId)).reduce(addTokenUsage, emptyTokenUsage());
    return [{
      role,
      provider: model.provider,
      modelId: model.modelId,
      ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
      durationMs: Math.max(0, Math.round(durationMs)),
      modelCalls: steps.length,
      inputTokens: tokens.inputTokens,
      outputTokens: tokens.outputTokens,
      fileReads: calls.filter((part) => part.toolName === "read_file").length,
      fileEdits: calls.filter((part) => part.toolName !== undefined && FILE_EDIT_TOOLS.has(part.toolName)).length,
      toolErrors: Object.values(countToolUsage(steps)).reduce((sum, tool) => sum + tool.errors, 0),
      ...(ciFixTurn ? { ciFixTurn } : {}),
    }];
  });
}
