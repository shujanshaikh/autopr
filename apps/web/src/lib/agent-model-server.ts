import "@tanstack/react-start/server-only";

import { createOpenAI } from "@ai-sdk/openai";
import type { HarnessModel } from "@autopr/agent";
import { catalogModel } from "@autopr/backend/convex/lib/agentModels";
import type { AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { modelCatalog } from "@autopr/runner/model-catalog";
import { providerModel, type ModelSelection } from "@autopr/runner/models";
import { createCodexFetch, DEFAULT_CODEX_BASE_URL } from "@opencoredev/loginwithchatgpt-core";
import { wrapLanguageModel } from "ai";
import { Effect, Option } from "effect";

import { CHATGPT_RESOURCE, chatGPTModels, chatGPTSession, codexConfig, handleChatGPTLimit } from "#/lib/chatgpt-server";
import type { WorkOSClient } from "#/lib/workos-client";
import { activeChatGPT, providersWithKeys, readHarnessKeys, requireHarnessKey, updateChatGPT, type ChatGPTSession } from "#/lib/harness-keys-server";

export interface UserModelSelection extends ModelSelection {
  readonly chatGPTSessionId?: string | undefined;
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

export const userModel = Effect.fn("userModel")(function* (userId: string, selection: UserModelSelection) {
  if (selection.chatGPTSessionId) {
    const session = yield* chatGPTSession(userId, selection.chatGPTSessionId);
    return yield* planModel(userId, session, selection);
  }
  const key = yield* requireHarnessKey(yield* readHarnessKeys(userId), selection.provider);
  return providerModel(selection, key);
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
  const catalog = yield* modelCatalog;
  const model = catalogModel(catalog, provider, catalog[provider].utilityModel);
  const key = keys[provider];
  return model && key ? Option.some<UtilityModel>(providerModel({ provider, model: model.id }, key, "utility")) : Option.none<UtilityModel>();
});
