import "@tanstack/react-start/server-only";

import { GrokOAuthError } from "@autopr/grok/core";

import { isAgentReasoningEffortSupported, type AgentProvider } from "#/lib/agent-models";
import {
  codexErrorResponse,
  createCodexAgentModelOptions,
  revokeCodexAgentModelOptions,
} from "#/lib/codex-auth-server";
import {
  createGrokAgentModelOptions,
  GrokConnectionError,
  grokErrorResponse,
  revokeGrokAgentModelOptions,
} from "#/lib/grok-auth-server";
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
    return isAgentReasoningEffortSupported({ provider: "xai", modelId: options.modelId }, reasoningEffort)
      ? { ...options, reasoningEffort: reasoningEffort as "low" | "medium" | "high" | "xhigh" }
      : options;
  }
  return createCodexAgentModelOptions(request, modelId, reasoningEffort, grantContext);
}

export function revokeAgentModelOptions(options: AgentModelOptions) {
  return options.provider === "xai"
    ? revokeGrokAgentModelOptions(options)
    : revokeCodexAgentModelOptions(options);
}

export function agentAuthErrorResponse(error: unknown, fallback: string) {
  return error instanceof GrokConnectionError || error instanceof GrokOAuthError
    ? grokErrorResponse(error, fallback)
    : codexErrorResponse(error, fallback);
}
