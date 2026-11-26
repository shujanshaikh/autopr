import { v, type Infer } from "convex/values";

import { getCodexReasoningEfforts, REASONING_EFFORTS, type CodexReasoningEffort } from "./codexModels";
import { workspaceModeValidator } from "./threadWorktree";

export const reasoningEffortValidator = v.union(...REASONING_EFFORTS.map((effort) => v.literal(effort)));

export const agentProviderValidator = v.union(v.literal("openai-codex"), v.literal("xai"));

export const MAX_MODEL_ID_LENGTH = 200;

export function isValidModelId(modelId: string) {
  return modelId.trim().length > 0 && modelId.length <= MAX_MODEL_ID_LENGTH;
}

export const projectSettingsValidator = v.object({
  model: v.optional(v.object({
    provider: agentProviderValidator,
    modelId: v.string(),
    reasoningEffort: v.optional(reasoningEffortValidator),
  })),
  workspaceMode: workspaceModeValidator,
  computerUseEnabled: v.boolean(),
  subAgentsEnabled: v.boolean(),
  demoEnabled: v.boolean(),
});

export type ProjectSettings = Infer<typeof projectSettingsValidator>;

export const DEFAULT_PROJECT_SETTINGS: ProjectSettings = {
  workspaceMode: "checkout",
  computerUseEnabled: true,
  subAgentsEnabled: true,
  demoEnabled: false,
};

/** The reasoning efforts a model accepts; project settings and both clients validate against it. */
export function getProjectReasoningEfforts(model: ProjectSettings["model"]): readonly CodexReasoningEffort[] {
  if (!model) return [];
  const id = model.modelId.toLowerCase();
  if (model.provider === "openai-codex") return getCodexReasoningEfforts(id);
  if (id.includes("non-reasoning")) return [];
  if (id.includes("grok-4.5") || id.includes("grok-4.3") || id.includes("grok-4.20")) return ["low", "medium", "high"];
  return id.includes("grok-3-mini") ? ["low", "high"] : [];
}
