import { v, type Infer } from "convex/values";

import { workspaceModeValidator } from "./threadWorktree";

export const REASONING_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

const STORED_REASONING_EFFORTS = [...REASONING_EFFORTS, "ultra"] as const;

export const reasoningEffortValidator = v.union(...STORED_REASONING_EFFORTS.map((effort) => v.literal(effort)));

export const requestedReasoningEffortValidator = v.union(...REASONING_EFFORTS.map((effort) => v.literal(effort)));

export const AGENT_PROVIDERS = ["anthropic", "openai"] as const;

export type AgentProvider = (typeof AGENT_PROVIDERS)[number];

const STORED_AGENT_PROVIDERS = [...AGENT_PROVIDERS, "claude-code", "codex", "openai-codex", "xai"] as const;

export const agentProviderValidator = v.union(...STORED_AGENT_PROVIDERS.map((provider) => v.literal(provider)));

export type StoredAgentProvider = Infer<typeof agentProviderValidator>;

export const requestedAgentProviderValidator = v.union(...AGENT_PROVIDERS.map((provider) => v.literal(provider)));

export function isAgentProvider(value: unknown): value is AgentProvider {
  return typeof value === "string" && AGENT_PROVIDERS.includes(value as AgentProvider);
}

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && REASONING_EFFORTS.includes(value as ReasoningEffort);
}

export function storedAgentProvider(value: string | undefined): AgentProvider | undefined {
  if (isAgentProvider(value)) return value;
  if (value === "claude-code") return "anthropic";
  return value === "codex" || value === "openai-codex" ? "openai" : undefined;
}

export function storedReasoningEffort(value: string | undefined): ReasoningEffort | undefined {
  if (value === "ultra") return "max";
  return isReasoningEffort(value) ? value : undefined;
}

export const MAX_MODEL_ID_LENGTH = 200;

export function isValidModelId(modelId: string) {
  return modelId.trim().length > 0 && modelId.length <= MAX_MODEL_ID_LENGTH;
}

const agentModelSettingValidator = v.object({
  provider: agentProviderValidator,
  modelId: v.string(),
  reasoningEffort: v.optional(reasoningEffortValidator),
});

export const projectSettingsValidator = v.object({
  model: v.optional(agentModelSettingValidator),
  planningModel: v.optional(agentModelSettingValidator),
  autoModel: v.optional(v.boolean()),
  autoPlanningModel: v.optional(v.boolean()),
  workspaceMode: v.optional(workspaceModeValidator),
  computerUseEnabled: v.optional(v.boolean()),
  subAgentsEnabled: v.boolean(),
  demoEnabled: v.optional(v.boolean()),
});

export type ProjectSettings = Infer<typeof projectSettingsValidator>;

export const DEFAULT_PROJECT_SETTINGS: ProjectSettings = {
  subAgentsEnabled: true,
};

export function storedModelSelection(model: ProjectSettings["model"]) {
  const provider = storedAgentProvider(model?.provider);
  return model && provider
    ? { provider, modelId: model.modelId, reasoningEffort: storedReasoningEffort(model.reasoningEffort) }
    : undefined;
}
