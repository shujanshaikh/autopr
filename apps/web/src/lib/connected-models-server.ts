import "@tanstack/react-start/server-only";

import { getAgentModelOptions, PROVIDER_LABELS, type AgentModelOption } from "@autopr/backend/convex/lib/agentModels";
import { AGENT_PROVIDERS } from "@autopr/backend/convex/lib/projectSettings";
import { Effect } from "effect";

import { ApiError } from "#/lib/api-route-server";
import { chatGPTModels } from "#/lib/chatgpt-server";
import { modelCatalog } from "#/lib/harness-catalog-server";
import { activeChatGPT, readHarnessKeys } from "#/lib/harness-keys-server";

export interface ConnectedModels {
  readonly models: readonly AgentModelOption[];
  readonly unavailable: readonly string[];
}

export const connectedModels = Effect.fn("connectedModels")(function* (userId: string) {
  const keys = yield* readHarnessKeys(userId);
  const plan = activeChatGPT(keys);
  const [catalog, planModels] = yield* Effect.all([
    modelCatalog,
    plan ? chatGPTModels(userId, plan.id).pipe(Effect.catchTag("ChatGPTError", (error) => Effect.succeed(error.message))) : Effect.succeed(undefined),
  ], { concurrency: "unbounded" });
  const connected = { anthropic: Boolean(keys.anthropic), openai: plan ? typeof planModels === "object" : Boolean(keys.openai) };
  return {
    models: getAgentModelOptions(
      typeof planModels === "object" ? { ...catalog, openai: planModels } : catalog,
      AGENT_PROVIDERS.filter((provider) => connected[provider]),
    ),
    unavailable: AGENT_PROVIDERS.filter((provider) => !connected[provider]).map((provider) =>
      provider === "openai" && typeof planModels === "string"
        ? planModels
        : `${PROVIDER_LABELS[provider]} is not connected. The user can connect it in Settings → Models.`),
  } satisfies ConnectedModels;
});

export function formatConnectedModels(connected: ConnectedModels, ownModelId?: string) {
  return [
    "Connected models:",
    ...connected.models.map((model) =>
      `- ${model.modelId} | ${model.label} | ${PROVIDER_LABELS[model.provider]}${model.modelId === ownModelId ? " | your model" : ""}`),
    ...connected.unavailable,
  ].join("\n");
}

const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

export const resolveModelChoice = Effect.fn("resolveModelChoice")(function* (userId: string, model: string | undefined) {
  if (!model?.trim()) return undefined;
  const connected = yield* connectedModels(userId);
  const name = plain(model);
  const found = connected.models.find((candidate) => plain(candidate.modelId) === name)
    ?? connected.models.find((candidate) => plain(candidate.label) === name);
  if (!found) {
    return yield* new ApiError({
      status: 400,
      code: "UNKNOWN_MODEL",
      message: `"${model.trim()}" is not a model the user has connected.\n\n${formatConnectedModels(connected)}`,
    });
  }
  return { agentProvider: found.provider, agentModel: found.modelId };
});
