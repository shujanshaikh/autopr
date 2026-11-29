import { v, type Infer } from "convex/values";

import { CLAUDE_REASONING_EFFORTS } from "./claudeModels";
import { getCodexReasoningEfforts, REASONING_EFFORTS, type CodexReasoningEffort } from "./codexModels";
import { getGrokReasoningEfforts } from "./grokModels";
import { workspaceModeValidator } from "./threadWorktree";

export const reasoningEffortValidator = v.union(...REASONING_EFFORTS.map((effort) => v.literal(effort)));

export const AGENT_PROVIDERS = ["openai-codex", "xai", "anthropic"] as const;

export type AgentProvider = (typeof AGENT_PROVIDERS)[number];

export const agentProviderValidator = v.union(...AGENT_PROVIDERS.map((provider) => v.literal(provider)));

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
  computerUseEnabled: v.boolean(),
  subAgentsEnabled: v.boolean(),
  demoEnabled: v.boolean(),
});

export type ProjectSettings = Infer<typeof projectSettingsValidator>;

export const DEFAULT_PROJECT_SETTINGS: ProjectSettings = {
  computerUseEnabled: true,
  subAgentsEnabled: true,
  demoEnabled: false,
};

export function getProjectReasoningEfforts(model: ProjectSettings["model"]): readonly CodexReasoningEffort[] {
  if (!model) return [];
  if (model.provider === "anthropic") return CLAUDE_REASONING_EFFORTS;
  return model.provider === "openai-codex"
    ? getCodexReasoningEfforts(model.modelId.toLowerCase())
    : getGrokReasoningEfforts(model.modelId);
}
