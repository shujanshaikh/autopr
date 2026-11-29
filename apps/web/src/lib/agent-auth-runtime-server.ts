import "@tanstack/react-start/server-only";

import { isAgentReasoningEffortSupported } from "@autopr/backend/convex/lib/agentModels";
import { Effect } from "effect";

import { createAnthropicLanguageModel } from "#/lib/anthropic-model-server";
import { codexAgentGrants, createCodexResponsesModel } from "#/lib/codex-auth-runtime-server";
import { createGrokResponsesModel, grokAgentGrants } from "#/lib/grok-auth-runtime-server";
import type { AgentModelOptions } from "#/lib/trigger-agent-contract";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue | undefined };
type ProviderOptions = Record<string, { [key: string]: JsonValue | undefined }>;

export const createAgentResponsesModel = (options: AgentModelOptions) => {
  switch (options.provider) {
    case "anthropic":
      return createAnthropicLanguageModel(options);
    case "xai":
      return createGrokResponsesModel(options);
    case "openai-codex":
      return createCodexResponsesModel(options);
  }
};

export const revokeAgentModelGrant = (options: AgentModelOptions) => {
  switch (options.provider) {
    case "anthropic":
      return Effect.void;
    case "xai":
      return grokAgentGrants.revoke(options.credentialsGrantId);
    case "openai-codex":
      return codexAgentGrants.revoke(options.credentialsGrantId);
  }
};

export function agentProviderOptions(
  options: AgentModelOptions,
  instructions: string,
): ProviderOptions {
  if (options.provider === "anthropic") {
    return {
      anthropic: {
        effort: options.reasoningEffort,
        thinking: {
          type: "adaptive",
          display: "summarized",
          blockBinding: { prefixMismatchBehavior: "drop_block" },
        },
        cacheControl: { type: "ephemeral" },
      },
    };
  }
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

export function agentSystemPrompt(options: AgentModelOptions, instructions: string) {
  return options.provider === "openai-codex" ? undefined : instructions;
}
