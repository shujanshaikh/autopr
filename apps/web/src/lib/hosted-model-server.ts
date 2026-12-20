import "@tanstack/react-start/server-only";

import { createAlibaba } from "@ai-sdk/alibaba";
import { createCerebras } from "@ai-sdk/cerebras";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createGateway } from "@ai-sdk/gateway";
import { createGroq } from "@ai-sdk/groq";
import { createMeta } from "@ai-sdk/meta";
import { createMistral } from "@ai-sdk/mistral";
import { createMoonshotAI } from "@ai-sdk/moonshotai";
import { createXai } from "@ai-sdk/xai";
import { createZai } from "@ai-sdk/zai";
import type { HarnessModel } from "@autopr/agent";
import type { AgentProvider, ReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from "ai";

export interface HostedSelection {
  readonly model: string;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly cacheKey?: string | undefined;
}

export function modelFamily(modelId: string): HarnessModel["family"] {
  if (/claude/i.test(modelId)) return "claude";
  if (/(?:^|[/.])gpt-(?!oss)/i.test(modelId)) return "gpt";
  return /gemini/i.test(modelId) ? "gemini" : undefined;
}

type Prompt = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"]["prompt"];

const withOpenRouterReasoning = (prompt: Prompt): Prompt => prompt.map((message) => message.role === "assistant" ? {
  ...message,
  content: message.content.map((part) => part.type === "reasoning" && !part.providerOptions?.openrouter
    ? { ...part, providerOptions: { openrouter: { reasoning_details: [{ type: "reasoning.text", text: part.text, format: "unknown" }] } } }
    : part),
} : message);

type HostedModel = (selection: HostedSelection, apiKey: string) => HarnessModel;

const openRouterModel: HostedModel = ({ model, reasoningEffort }, apiKey) => {
  const family = modelFamily(model);
  return {
    model: wrapLanguageModel({
      model: createOpenRouter({ apiKey, compatibility: "strict" })(model),
      middleware: { specificationVersion: "v4", transformParams: async ({ params }) => ({ ...params, prompt: withOpenRouterReasoning(params.prompt) }) },
    }),
    family,
    replayReasoning: !family,
    providerOptions: { openrouter: {
      ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
      ...(family === "claude" ? { cache_control: { type: "ephemeral" } } : {}),
    } },
  };
};

function hosted(model: LanguageModel, { model: id, reasoningEffort }: HostedSelection): HarnessModel {
  const family = modelFamily(id);
  return { model, family, replayReasoning: !family, ...(reasoningEffort ? { reasoning: reasoningEffort } : {}) };
}

const vercelModel: HostedModel = (selection, apiKey) => ({
  ...hosted(createGateway({ apiKey })(selection.model), selection),
  providerOptions: { gateway: { caching: "auto", ...(selection.cacheKey ? { sessionId: selection.cacheKey } : {}) } },
});

const xaiModel: HostedModel = (selection, apiKey) => ({
  ...hosted(createXai({ apiKey })(selection.model), selection),
  replayReasoning: false,
  providerOptions: { xai: { store: false, ...(selection.cacheKey ? { promptCacheKey: selection.cacheKey } : {}) } },
});

const mistralModel: HostedModel = (selection, apiKey) => ({
  ...hosted(createMistral({ apiKey })(selection.model), selection),
  replayReasoning: selection.reasoningEffort !== undefined && selection.reasoningEffort !== "none",
  ...(selection.cacheKey ? { providerOptions: { mistral: { promptCacheKey: selection.cacheKey } } } : {}),
});

const moonshotModel: HostedModel = (selection, apiKey) => ({
  ...hosted(createMoonshotAI({ apiKey })(selection.model), selection),
  ...(selection.cacheKey ? { providerOptions: { moonshotai: { promptCacheKey: selection.cacheKey } } } : {}),
});

const metaModel: HostedModel = (selection, apiKey) => ({
  ...hosted(createMeta({ apiKey })(selection.model), selection),
  replayReasoning: false,
  providerOptions: { meta: { store: false, ...(selection.cacheKey ? { promptCacheKey: selection.cacheKey } : {}) } },
});

const groqModel: HostedModel = (selection, apiKey) => ({
  ...hosted(createGroq({ apiKey })(selection.model), selection),
  ...(selection.reasoningEffort === "none" ? { providerOptions: { groq: { reasoningEffort: "none" } } } : {}),
});

const cerebrasModel: HostedModel = (selection, apiKey) => ({
  ...hosted(createCerebras({ apiKey })(selection.model), selection),
  ...(selection.cacheKey ? { providerOptions: { cerebras: { promptCacheKey: selection.cacheKey } } } : {}),
});

export const HOSTED_MODELS: Record<Exclude<AgentProvider, "anthropic" | "openai" | "google">, HostedModel> = {
  openrouter: openRouterModel,
  vercel: vercelModel,
  xai: xaiModel,
  mistral: mistralModel,
  deepseek: (selection, apiKey) => hosted(createDeepSeek({ apiKey })(selection.model), selection),
  moonshotai: moonshotModel,
  zai: (selection, apiKey) => hosted(createZai({ apiKey })(selection.model), selection),
  alibaba: (selection, apiKey) => hosted(createAlibaba({ apiKey })(selection.model), selection),
  meta: metaModel,
  groq: groqModel,
  cerebras: cerebrasModel,
};
