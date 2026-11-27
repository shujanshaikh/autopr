import "@tanstack/react-start/server-only";

import type { AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { getGrokReasoningEfforts } from "@autopr/backend/convex/lib/grokModels";
import { createCodexAgentModelOptions } from "#/lib/codex-auth-server";
import { createGrokAgentModelOptions } from "#/lib/grok-auth-server";
import type { AgentModelOptions, AgentTaskId } from "#/lib/trigger-agent-contract";

export async function createAgentModelOptions<TTaskId extends AgentTaskId>(
  request: Request,
  provider: AgentProvider | undefined,
  modelId: string | undefined,
  reasoningEffort: string | undefined,
  grantContext: { taskId: TTaskId; contextId: string },
): Promise<AgentModelOptions<TTaskId>> {
  if (provider === "xai") {
    const options = await createGrokAgentModelOptions(modelId, grantContext);
    const supportedEffort = getGrokReasoningEfforts(options.modelId).find((effort) => effort === reasoningEffort);
    return supportedEffort ? { ...options, reasoningEffort: supportedEffort } : options;
  }
  return createCodexAgentModelOptions(request, modelId, reasoningEffort, grantContext);
}
