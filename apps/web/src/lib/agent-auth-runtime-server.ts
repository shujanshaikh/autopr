import "@tanstack/react-start/server-only";

import {
  createCodexResponsesModel,
  revokeCodexAgentGrant,
} from "#/lib/codex-auth-runtime-server";
import { createGrokResponsesModel, revokeGrokAgentGrant } from "#/lib/grok-auth-runtime-server";
import { isAgentReasoningEffortSupported } from "#/lib/agent-models";
import type { AgentModelOptions } from "#/lib/trigger-agent-contract";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue | undefined };
type ProviderOptions = Record<string, { [key: string]: JsonValue | undefined }>;

export function createAgentResponsesModel(options: AgentModelOptions) {
  return options.provider === "xai"
    ? createGrokResponsesModel(options)
    : createCodexResponsesModel(options);
}

/** Reuses one authenticated model instance for the parent and its sub-agents. */
export async function createAgentResponseModels(options: AgentModelOptions) {
  const model = await createAgentResponsesModel(options);

  return {
    parent: model,
    subAgent: model,
    subAgentOptions: options,
  };
}

export function revokeAgentModelGrant(options: AgentModelOptions) {
  return options.provider === "xai"
    ? revokeGrokAgentGrant(options.credentialsGrantId)
    : revokeCodexAgentGrant(options.credentialsGrantId);
}

export function agentProviderOptions(
  options: AgentModelOptions,
  instructions: string,
): ProviderOptions {
  if (options.provider === "xai") {
    const reasoningEffort = isAgentReasoningEffortSupported(options, options.reasoningEffort)
      ? options.reasoningEffort
      : undefined;
    return {
      xai: {
        reasoningEffort,
        store: false,
      },
    };
  }
  return {
    openai: {
      store: false,
      instructions,
      parallelToolCalls: true,
      promptCacheKey: options.promptCacheKey,
      reasoningEffort: options.reasoningEffort,
      reasoningSummary: "auto",
      include: ["reasoning.encrypted_content"],
    },
  };
}

/** OpenAI receives this through Responses `instructions`; xAI uses a system message. */
export function agentSystemPrompt(options: AgentModelOptions, instructions: string) {
  return options.provider === "xai" ? instructions : undefined;
}
