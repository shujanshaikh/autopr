import "@tanstack/react-start/server-only";

import { getGrokReasoningEfforts } from "@autopr/backend/convex/lib/grokModels";
import type { AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { Effect } from "effect";

import { createCodexAgentModelOptions } from "#/lib/codex-auth-server";
import { createGrokAgentModelOptions } from "#/lib/grok-auth-server";
import type { AgentModelOptions, AgentTaskId } from "#/lib/trigger-agent-contract";

export const createAgentModelOptions = Effect.fn("createAgentModelOptions")(function* <TTaskId extends AgentTaskId>(
  request: Request,
  provider: AgentProvider | undefined,
  modelId: string | undefined,
  reasoningEffort: string | undefined,
  grantContext: { taskId: TTaskId; contextId: string },
) {
  if (provider === "xai") {
    const options = yield* createGrokAgentModelOptions(modelId, grantContext);
    const supportedEffort = getGrokReasoningEfforts(options.modelId).find((effort) => effort === reasoningEffort);
    const result: AgentModelOptions<TTaskId> = supportedEffort ? { ...options, reasoningEffort: supportedEffort } : options;
    return result;
  }
  const result: AgentModelOptions<TTaskId> = yield* createCodexAgentModelOptions(request, modelId, reasoningEffort, grantContext);
  return result;
});
