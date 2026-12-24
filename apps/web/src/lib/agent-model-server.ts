import "@tanstack/react-start/server-only";

import { gzipSync } from "node:zlib";

import { anthropicModelCapabilities, createAnthropic, type AnthropicLanguageModelOptions } from "@ai-sdk/anthropic";
import { createGoogle, type GoogleLanguageModelOptions } from "@ai-sdk/google";
import { createOpenAI, type OpenAILanguageModelResponsesOptions } from "@ai-sdk/openai";
import type { HarnessModel } from "@autopr/agent";
import { catalogModel } from "@autopr/backend/convex/lib/agentModels";
import type { AgentProvider, ReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import { createCodexFetch, DEFAULT_CODEX_BASE_URL } from "@opencoredev/loginwithchatgpt-core";
import { wrapLanguageModel, type Tool } from "ai";
import { Effect, Option } from "effect";

import { CHATGPT_RESOURCE, chatGPTModels, chatGPTSession, codexConfig, handleChatGPTLimit } from "#/lib/chatgpt-server";
import type { WorkOSClient } from "#/lib/workos-client";
import { modelCatalog } from "#/lib/harness-catalog-server";
import { HOSTED_MODELS } from "#/lib/hosted-model-server";
import { modelApi, type ModelApi } from "#/lib/models-dev-server";
import { activeChatGPT, providersWithKeys, readHarnessKeys, requireHarnessKey, updateChatGPT, type ChatGPTSession } from "#/lib/harness-keys-server";

export interface ModelSelection {
  readonly provider: AgentProvider;
  readonly model: string;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly chatGPTSessionId?: string | undefined;
  readonly cacheKey?: string | undefined;
  readonly api?: ModelApi | undefined;
  readonly details?: Readonly<Record<string, string>> | undefined;
}

type ModelUse = "agent" | "utility";
type ProviderOptions = NonNullable<HarnessModel["providerOptions"]>;

const forProvider = (options: object) => options as ProviderOptions[string];

const BINDS_THINKING_TO_HISTORY = /^claude-(?:(?:fable|mythos)-5-[1-9]|(?:opus|sonnet|haiku)-5-5)/;
const RETRIES_DECLINED_TURNS = /^claude-(?:fable-5(?:-[12])?|opus-5(?:-5)?|sonnet-5-5)$/;
const EDITS_WITH_PATCHES = /^gpt-(?:5\.[4-9]|[6-9])(?!.*(?:chat|codex))/;

function anthropicOptions(model: string, requested: ReasoningEffort | undefined): AnthropicLanguageModelOptions {
  const effort = requested === "none" ? "low" : requested;
  const id = model.replace(/-\d{8}$/, "");
  const known = anthropicModelCapabilities(id)?.endpoints.messages.capabilities;
  const adaptive = known ? known.reasoning.adaptive : true;
  return {
    cacheControl: { type: "ephemeral" },
    ...(adaptive
      ? {
          thinking: {
            type: "adaptive",
            display: "summarized",
            ...(BINDS_THINKING_TO_HISTORY.test(id) ? { blockBinding: { prefixMismatchBehavior: "drop_block" } } : {}),
          },
        }
      : {}),
    ...(adaptive && effort ? { effort } : {}),
    ...(RETRIES_DECLINED_TURNS.test(id) ? { fallbacks: "default" } : {}),
  };
}

const ANTHROPIC_GZIP_MIN_BYTES = 4_096;
const ANTHROPIC_GZIP_LEVEL = 6;

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function isJsonContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || (mediaType.startsWith("application/") && mediaType.endsWith("+json"));
}

export function createAnthropicGzipFetch(
  baseFetch: FetchLike = (input, init) => fetch(input, init),
): FetchLike {
  let gzipRejected = false;
  return async (input, init) => {
    if (gzipRejected) return baseFetch(input, init);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const body = init?.body;
    if (method !== "POST" || (typeof body !== "string" && !(body instanceof Uint8Array))) {
      return baseFetch(input, init);
    }
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (headers.has("content-encoding") || !isJsonContentType(headers.get("content-type"))) {
      return baseFetch(input, init);
    }
    const byteLength = typeof body === "string" ? Buffer.byteLength(body, "utf8") : body.byteLength;
    if (byteLength < ANTHROPIC_GZIP_MIN_BYTES) {
      return baseFetch(input, init);
    }
    const compressed = gzipSync(body, { level: ANTHROPIC_GZIP_LEVEL });
    if (compressed.byteLength >= byteLength) return baseFetch(input, init);
    headers.set("content-encoding", "gzip");
    headers.delete("content-length");
    const response = await baseFetch(input, { ...init, headers, body: compressed });
    if (response.status === 400) {
      const reason = await response.clone().text().catch(() => "");
      if (!/content[ -]encoding|gzip|invalid json|malformed json/i.test(reason)) return response;
    } else if (response.status !== 415) return response;
    await response.body?.cancel().catch(() => {});
    const plain = await baseFetch(input, init);
    if (plain.ok) gzipRejected = true;
    return plain;
  };
}

function anthropicModel(selection: ModelSelection, apiKey: string, use: ModelUse): HarnessModel {
  const compress = process.env.AUTOPR_ANTHROPIC_GZIP === "true";
  const model = createAnthropic({ apiKey, ...(compress ? { fetch: createAnthropicGzipFetch() } : {}) })(selection.model);
  const effort = selection.reasoningEffort;
  if (use === "utility") {
    return { model, ...(effort ? { reasoning: effort } : {}), providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } };
  }
  const options = anthropicOptions(selection.model, effort);
  return {
    model,
    family: "claude",
    ...(effort && !options.effort ? { reasoning: effort } : {}),
    providerOptions: { anthropic: forProvider(options) },
    instructionOptions: { anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } } },
    historyOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
  };
}

function openaiModel(selection: ModelSelection, apiKey: string, use: ModelUse): HarnessModel {
  const provider = createOpenAI({ apiKey });
  const model = provider(selection.model);
  const reasoning = selection.reasoningEffort ? { reasoning: selection.reasoningEffort } : {};
  if (use === "utility") return { model, ...reasoning, providerOptions: { openai: { store: false } } };
  const options: OpenAILanguageModelResponsesOptions = {
    store: false,
    ...(selection.cacheKey ? { promptCacheKey: selection.cacheKey } : {}),
  };
  return {
    model,
    family: "gpt",
    ...reasoning,
    providerOptions: { openai: forProvider(options) },
    ...(EDITS_WITH_PATCHES.test(selection.model)
      ? { patchTool: (apply) => provider.tools.applyPatch({ execute: ({ operation }) => apply(operation) }) as unknown as Tool }
      : {}),
  };
}

function googleModel(selection: ModelSelection, apiKey: string, use: ModelUse): HarnessModel {
  const model = createGoogle({ apiKey })(selection.model);
  const reasoning = selection.reasoningEffort ? { reasoning: selection.reasoningEffort } : {};
  if (use === "utility") return { model, ...reasoning };
  const options: GoogleLanguageModelOptions = { thinkingConfig: { includeThoughts: true } };
  return { model, family: "gemini", ...reasoning, providerOptions: { google: forProvider(options) } };
}

type ProviderModel = (selection: ModelSelection, apiKey: string, use: ModelUse) => HarnessModel;

const PROVIDER_MODELS: Record<AgentProvider, ProviderModel> = {
  anthropic: anthropicModel,
  openai: openaiModel,
  google: googleModel,
  ...HOSTED_MODELS,
};

export function providerModel(selection: ModelSelection, apiKey: string, use: ModelUse = "agent"): HarnessModel {
  return PROVIDER_MODELS[selection.provider](selection, apiKey, use);
}

const planModel = Effect.fnUntraced(function* (userId: string, session: ChatGPTSession, selection: ModelSelection) {
  const run = Effect.runPromiseWith(yield* Effect.context<WorkOSClient>());
  const { id: sessionId, codexAccountId } = session;
  const accessToken = async () => (await run(chatGPTSession(userId, sessionId))).accessToken;
  const provider = createOpenAI(codexAccountId ? {
    baseURL: DEFAULT_CODEX_BASE_URL,
    apiKey: "login-with-chatgpt",
    fetch: createCodexFetch({
      config: codexConfig(120_000),
      getAuth: async () => ({ accountId: codexAccountId, accessToken: await accessToken() }),
    }),
  } : {
    baseURL: CHATGPT_RESOURCE,
    apiKey: accessToken,
    fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
  });
  const namespace = { name: "autopr", description: "Autopr coding tools" };
  const model = wrapLanguageModel({
    model: provider.responses(selection.model),
    middleware: {
      specificationVersion: "v4",
      wrapStream: handleChatGPTLimit(
        () => run(updateChatGPT(userId, (session) => Effect.succeed(
          session?.id === sessionId ? { ...session, limitReached: true } : session,
        )).pipe(Effect.ignore)),
      ),
      transformParams: async ({ params }) => ({
        ...params,
        prompt: params.prompt.map((message) => message.role === "assistant" ? {
          ...message,
          content: message.content.map((part) => part.type === "tool-call"
            ? { ...part, providerOptions: { openai: { namespace: namespace.name } } }
            : part),
        } : message),
        tools: params.tools?.map((tool) => tool.type === "function"
          ? { ...tool, providerOptions: { openai: { namespace } } }
          : tool),
      }),
    },
  });
  return {
    model,
    family: "gpt",
    reasoning: selection.reasoningEffort,
    providerOptions: { openai: {
      store: false, systemMessageMode: "developer",
      ...(selection.cacheKey ? { promptCacheKey: selection.cacheKey } : {}),
    } },
  } satisfies HarnessModel;
});

export const userModel = Effect.fn("userModel")(function* (userId: string, selection: ModelSelection) {
  if (selection.chatGPTSessionId) {
    const session = yield* chatGPTSession(userId, selection.chatGPTSessionId);
    return yield* planModel(userId, session, selection);
  }
  const keys = yield* readHarnessKeys(userId);
  const key = yield* requireHarnessKey(keys, selection.provider);
  const api = yield* modelApi(selection.provider, selection.model);
  return providerModel({ ...selection, api, details: keys.details?.[selection.provider] }, key);
});

type UtilityModel = HarnessModel & { stream?: boolean };

export const utilityModel = Effect.fn("utilityModel")(function* (userId: string, preferred: AgentProvider | undefined) {
  const keys = yield* readHarnessKeys(userId);
  const available = providersWithKeys(keys);
  const provider = preferred && available.includes(preferred) ? preferred : available[0];
  if (!provider) return Option.none<UtilityModel>();
  const plan = provider === "openai" ? activeChatGPT(keys) : undefined;
  if (plan) {
    const { defaultModel } = yield* chatGPTModels(userId, plan.id);
    const model = yield* planModel(userId, plan, { provider, model: defaultModel });
    return Option.some<UtilityModel>({ ...model, stream: true });
  }
  const catalog = yield* modelCatalog([provider], keys.details);
  const model = catalogModel(catalog, provider, catalog[provider]?.utilityModel);
  const key = keys[provider];
  if (!model || !key) return Option.none<UtilityModel>();
  const api = yield* modelApi(provider, model.id);
  return Option.some<UtilityModel>(providerModel({ provider, model: model.id, api, details: keys.details?.[provider] }, key, "utility"));
});
