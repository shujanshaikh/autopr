import "@tanstack/react-start/server-only";

import { getAgentModelOptions, PROVIDER_LABELS, type AgentModelOption, type ProviderModels } from "@autopr/backend/convex/lib/agentModels";
import { AGENT_PROVIDERS, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { Effect } from "effect";

import { ApiError } from "#/lib/api-route-server";
import { ChatGPTError, chatGPTModels } from "#/lib/chatgpt-server";
import { modelCatalog } from "#/lib/harness-catalog-server";
import { activeChatGPT, readHarnessKeys } from "#/lib/harness-keys-server";

export interface ConnectedModels {
  readonly models: readonly AgentModelOption[];
  readonly unavailable: readonly string[];
}

const NO_MODELS: ProviderModels = { models: [] };

const notConnected = (provider: AgentProvider) =>
  `${PROVIDER_LABELS[provider]} is not connected. The user can connect it in Settings → Models.`;

export const connectedModels = Effect.fn("connectedModels")(function* (userId: string) {
  const keys = yield* readHarnessKeys(userId);
  const plan = activeChatGPT(keys);
  const usesKey = { anthropic: Boolean(keys.anthropic), openai: Boolean(keys.openai) && !plan };
  const [catalog, planModels] = yield* Effect.all([
    usesKey.anthropic || usesKey.openai ? modelCatalog : Effect.succeed(undefined),
    plan ? chatGPTModels(userId, plan.id).pipe(Effect.catchTag("ChatGPTError", (error) => Effect.succeed(error))) : Effect.succeed(undefined),
  ], { concurrency: "unbounded" });
  const planIssue = planModels instanceof ChatGPTError ? planModels.message : undefined;
  const available: Record<AgentProvider, ProviderModels | undefined> = {
    anthropic: usesKey.anthropic ? catalog?.anthropic : undefined,
    openai: planModels instanceof ChatGPTError ? undefined : planModels ?? (usesKey.openai ? catalog?.openai : undefined),
  };
  return {
    models: getAgentModelOptions({ anthropic: available.anthropic ?? NO_MODELS, openai: available.openai ?? NO_MODELS }),
    unavailable: AGENT_PROVIDERS.flatMap((provider) =>
      available[provider] ? [] : [provider === "openai" && planIssue ? planIssue : notConnected(provider)]),
  } satisfies ConnectedModels;
});

export function formatConnectedModels(connected: ConnectedModels, ownModelId?: string) {
  return [
    connected.models.length === 0 ? "No models are connected." : "Connected models:",
    ...connected.models.map((model) => [
      `- ${model.modelId}`,
      model.label,
      PROVIDER_LABELS[model.provider],
      model.modelId === ownModelId ? "your model" : undefined,
    ].filter(Boolean).join(" | ")),
    ...connected.unavailable,
  ].join("\n");
}

const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

export function findConnectedModel(models: readonly AgentModelOption[], requested: string) {
  const exact = models.find((model) => model.modelId === requested);
  if (exact) return exact;
  const name = plain(requested);
  const named = models.filter((model) => plain(model.modelId) === name || plain(model.label) === name);
  return named.length === 1 ? named[0] : undefined;
}

export const resolveModelChoice = Effect.fn("resolveModelChoice")(function* (userId: string, model: string | undefined) {
  const requested = model?.trim();
  if (!requested) return undefined;
  const connected = yield* connectedModels(userId);
  const found = findConnectedModel(connected.models, requested);
  if (!found) {
    return yield* new ApiError({
      status: 400,
      code: "UNKNOWN_MODEL",
      message: `"${requested}" is not a model the user has connected.\n\n${formatConnectedModels(connected)}`,
    });
  }
  return { agentProvider: found.provider, agentModel: found.modelId };
});
