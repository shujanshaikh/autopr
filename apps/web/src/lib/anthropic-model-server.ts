import { createAnthropic } from "@ai-sdk/anthropic";
import {
  CLAUDE_MODEL_IDS,
  CLAUDE_REASONING_EFFORTS,
  selectClaudeModel,
} from "@autopr/backend/convex/lib/claudeModels";
import { Effect, Option, Schema } from "effect";

import type { AgentGrantContext, AgentTaskId, AnthropicAgentModelOptions } from "#/lib/trigger-agent-contract";
import { optionalEnv } from "#/lib/workos-client";

export class AnthropicConnectionError extends Schema.TaggedError<AnthropicConnectionError>()("AnthropicConnectionError", {
  message: Schema.String,
  status: Schema.Number,
}) {}

const apiKey = Effect.gen(function* () {
  const key = yield* optionalEnv("ANTHROPIC_API_KEY");
  if (Option.isNone(key)) {
    return yield* new AnthropicConnectionError({ message: "Set ANTHROPIC_API_KEY to use Claude models.", status: 401 });
  }
  return key.value.trim();
});

export const getAnthropicConnectionStatus = Effect.gen(function* () {
  const key = yield* optionalEnv("ANTHROPIC_API_KEY");
  return Option.isSome(key)
    ? { connected: true as const, models: CLAUDE_MODEL_IDS }
    : { connected: false as const };
});

export const createAnthropicAgentModelOptions = Effect.fn("createAnthropicAgentModelOptions")(function* <TTaskId extends AgentTaskId>(
  modelId: string | undefined,
  reasoningEffort: string | undefined,
  credentialsGrantContext: AgentGrantContext<TTaskId>,
) {
  yield* apiKey;
  const selectedModel = modelId?.trim() || selectClaudeModel(CLAUDE_MODEL_IDS);
  if (!selectedModel || !CLAUDE_MODEL_IDS.includes(selectedModel)) {
    return yield* new AnthropicConnectionError({ message: "Selected Claude model is not available.", status: 400 });
  }
  return {
    provider: "anthropic",
    modelId: selectedModel,
    reasoningEffort: CLAUDE_REASONING_EFFORTS.find((effort) => effort === reasoningEffort) ?? "high",
    credentialsGrantContext,
  } satisfies AnthropicAgentModelOptions<TTaskId>;
});

export const createAnthropicLanguageModel = Effect.fn("createAnthropicLanguageModel")(function* (options: { modelId: string }) {
  return createAnthropic({ apiKey: yield* apiKey }).languageModel(options.modelId);
});
