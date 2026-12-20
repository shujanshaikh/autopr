import "@tanstack/react-start/server-only";

import { createAlibaba } from "@ai-sdk/alibaba";
import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { anthropicModelCapabilities, createAnthropic } from "@ai-sdk/anthropic";
import { createCerebras } from "@ai-sdk/cerebras";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createGateway } from "@ai-sdk/gateway";
import { createGoogle } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createMeta } from "@ai-sdk/meta";
import { createMistral } from "@ai-sdk/mistral";
import { createMoonshotAI } from "@ai-sdk/moonshotai";
import { createOpenAI } from "@ai-sdk/openai";
import { OpenAICompatibleChatLanguageModel } from "@ai-sdk/openai-compatible";
import { createXai } from "@ai-sdk/xai";
import { createZai } from "@ai-sdk/zai";
import type { HarnessModel } from "@autopr/agent";
import type { AgentProvider, ReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { defaultSettingsMiddleware, wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from "ai";
import type { ModelApi } from "#/lib/models-dev-server";
import { z } from "zod";

export interface HostedSelection {
  readonly model: string;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly cacheKey?: string | undefined;
  readonly api?: ModelApi | undefined;
  readonly details?: Readonly<Record<string, string>> | undefined;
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

const ErrorBody = z.union([
  z.object({ error: z.looseObject({ message: z.string() }) }),
  z.object({ error: z.string() }).transform(({ error }) => ({ error: { message: error } })),
  z.object({ message: z.string() }).transform(({ message }) => ({ error: { message } })),
  z.object({ detail: z.string() }).transform(({ detail }) => ({ error: { message: detail } })),
]);

type Headers = Record<string, string>;

const withoutRedirects: typeof fetch = (input, init) => fetch(input, { ...init, redirect: "error" });

const compatible = (baseURL: string, headers: Headers = {}, send?: typeof fetch): HostedModel => (selection, apiKey) => hosted(new OpenAICompatibleChatLanguageModel(selection.model, {
  provider: "hosted.chat",
  url: ({ path }) => `${baseURL}${path}`,
  headers: () => ({ ...headers, authorization: `Bearer ${apiKey}` }),
  includeUsage: true,
  ...(send ? { fetch: send } : {}),
  errorStructure: { errorSchema: ErrorBody, errorToMessage: ({ error }: z.infer<typeof ErrorBody>) => error.message },
}), selection);

const fireworks = compatible("https://api.fireworks.ai/inference/v1");
const fireworksUS = compatible("https://us.api.fireworks.ai/inference/v1");
const fireworksModel: HostedModel = (selection, apiKey) => (/-us(?:-|$)/.test(selection.model) ? fireworksUS : fireworks)(selection, apiKey);

const MAX_OUTPUT_TOKENS = 32_000;
const CACHED = { anthropic: { cacheControl: { type: "ephemeral" } } } as const;

interface MixedApis {
  readonly chat: string;
  readonly responses: string;
  readonly anthropic?: string;
  readonly google?: string;
  readonly headers?: Headers;
  readonly bearer?: boolean;
  readonly send?: typeof fetch;
}

function mixedModel(selection: HostedSelection, apiKey: string, { headers, bearer, send, ...urls }: MixedApis): HarnessModel {
  const { model, cacheKey, reasoningEffort, api = "chat" } = selection;
  const baseURL = urls[api];
  if (api === "chat" || !baseURL) return compatible(urls.chat, headers, send)(selection, apiKey);
  const settings = { apiKey, baseURL, ...(headers ? { headers } : {}), ...(send ? { fetch: send } : {}) };
  if (api === "anthropic") {
    const { apiKey: authToken, ...shared } = settings;
    const claude = createAnthropic(bearer ? { ...shared, authToken } : settings)(model);
    const listed = anthropicModelCapabilities(model.slice(model.lastIndexOf("/") + 1).replaceAll(".", "-"));
    const adaptive = modelFamily(model) === "claude" && listed?.endpoints.messages.capabilities.reasoning.adaptive !== false;
    return {
      ...hosted(anthropicModelCapabilities(model) ? claude : wrapLanguageModel({
        model: claude,
        middleware: defaultSettingsMiddleware({ settings: { maxOutputTokens: MAX_OUTPUT_TOKENS } }),
      }), selection),
      ...(adaptive && reasoningEffort && reasoningEffort !== "none" ? {
        reasoning: undefined,
        providerOptions: { anthropic: { thinking: { type: "adaptive", display: "summarized" }, effort: reasoningEffort } },
      } : {}),
      replayReasoning: false,
      instructionOptions: CACHED,
      historyOptions: CACHED,
    };
  }
  if (api === "google") {
    return { ...hosted(createGoogle(settings)(model), selection), providerOptions: { google: { thinkingConfig: { includeThoughts: true } } } };
  }
  return {
    ...hosted(createOpenAI(settings).responses(model), selection),
    replayReasoning: false,
    providerOptions: { openai: {
      store: false,
      ...(cacheKey ? { promptCacheKey: cacheKey } : {}),
      ...(reasoningEffort && !model.startsWith("gpt-") ? { forceReasoning: true, systemMessageMode: "system" } : {}),
    } },
  };
}

const openCode = (root: string): HostedModel => (selection, apiKey) => mixedModel(selection, apiKey, {
  chat: `${root}/openai/v1`,
  responses: `${root}/openai/v1`,
  anthropic: `${root}/anthropic/v1`,
  google: `${root}/google/v1beta`,
  headers: { "User-Agent": "autopr", "x-opencode-session": selection.cacheKey ?? crypto.randomUUID() },
});

const CACHE_POINT = { bedrock: { cachePoint: { type: "default" } } } as const;

const bedrockModel: HostedModel = (selection, apiKey) => ({
  ...hosted(createAmazonBedrock({ apiKey, region: selection.details?.region })(selection.model), selection),
  replayReasoning: false,
  ...(modelFamily(selection.model) === "claude" ? { instructionOptions: CACHE_POINT, historyOptions: CACHE_POINT } : {}),
});

const azureModel: HostedModel = (selection, apiKey) => {
  const resource = selection.details?.resource;
  const openai = `https://${resource}.openai.azure.com/openai/v1`;
  return mixedModel(selection, apiKey, { chat: openai, responses: openai, anthropic: `https://${resource}.services.ai.azure.com/anthropic/v1` });
};

const cloudflareModel: HostedModel = (selection, apiKey) => {
  const base = `https://api.cloudflare.com/client/v4/accounts/${selection.details?.account}/ai/v1`;
  return mixedModel(selection, apiKey, {
    chat: base,
    responses: base,
    anthropic: base,
    bearer: true,
    headers: { "cf-aig-gateway-id": selection.details?.gateway ?? "default" },
  });
};

const trimmed = (address = "") => address.replace(/\/+$/, "");

const neonModel: HostedModel = (selection, apiKey) => {
  const host = trimmed(selection.details?.host);
  return mixedModel(selection, apiKey, { chat: `${host}/v1`, responses: `${host}/openai/v1`, send: withoutRedirects });
};

const customModel: HostedModel = (selection, apiKey) =>
  compatible(trimmed(selection.details?.address), {}, withoutRedirects)(selection, apiKey);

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
  togetherai: compatible("https://api.together.ai/v1"),
  minimax: compatible("https://api.minimax.io/v1"),
  "fireworks-ai": fireworksModel,
  deepinfra: compatible("https://api.deepinfra.com/v1/openai"),
  baseten: compatible("https://inference.baseten.co/v1"),
  nvidia: compatible("https://integrate.api.nvidia.com/v1"),
  huggingface: compatible("https://router.huggingface.co/v1"),
  "ollama-cloud": compatible("https://ollama.com/v1"),
  llmgateway: compatible("https://api.llmgateway.io/v1"),
  opencode: openCode("https://opencode.ai/inference"),
  "opencode-go": openCode("https://opencode.ai/inference/go"),
  "kimi-code": compatible("https://api.kimi.ai/coding/v1", { "User-Agent": "autopr" }),
  "amazon-bedrock": bedrockModel,
  azure: azureModel,
  "cloudflare-ai-gateway": cloudflareModel,
  "cloudflare-workers-ai": cloudflareModel,
  neon: neonModel,
  custom: customModel,
};
