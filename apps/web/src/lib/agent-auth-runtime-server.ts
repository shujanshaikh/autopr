import "@tanstack/react-start/server-only";

import { isAgentReasoningEffortSupported } from "@autopr/backend/convex/lib/agentModels";

import { codexAgentGrants, createCodexResponsesModel } from "#/lib/codex-auth-runtime-server";
import { createGrokResponsesModel, grokAgentGrants } from "#/lib/grok-auth-runtime-server";
import type { AgentModelOptions } from "#/lib/trigger-agent-contract";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue | undefined };
type ProviderOptions = Record<string, { [key: string]: JsonValue | undefined }>;

/** The run's model, redeeming its credential grant on the first request. */
export const createAgentResponsesModel = (options: AgentModelOptions) =>
  options.provider === "xai"
    ? createGrokResponsesModel(options)
    : createCodexResponsesModel(options);

/** Deletes the run's credential grant, if it was not redeemed yet. */
export const revokeAgentModelGrant = (options: AgentModelOptions) =>
  options.provider === "xai"
    ? grokAgentGrants.revoke(options.credentialsGrantId)
    : codexAgentGrants.revoke(options.credentialsGrantId);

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
