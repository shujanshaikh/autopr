import { selectAgentReasoningEffort } from "@autopr/backend/convex/lib/agentModels";
import { normalizeCodexModelList, selectCodexModel } from "@autopr/backend/convex/lib/codexModels";
import { getProjectReasoningEfforts, type ProjectSettings } from "@autopr/backend/convex/lib/projectSettings";

function getCodexModelOptions(availableModels: readonly string[] | undefined, selected?: string) {
  const models = normalizeCodexModelList(availableModels);
  return selected && !models.includes(selected) ? [selected, ...models] : models;
}

export function resolveAgentDefaults({ savedModel, modelChoice, reasoningChoice, codexModels }: {
  savedModel?: ProjectSettings["model"];
  modelChoice?: string;
  reasoningChoice?: string;
  codexModels?: readonly string[];
}) {
  const provider = !modelChoice || modelChoice === savedModel?.modelId
    ? savedModel?.provider ?? "openai-codex" : "openai-codex";
  const model = provider !== "openai-codex" ? savedModel?.modelId
    : selectCodexModel(codexModels, modelChoice ?? savedModel?.modelId);
  const requestedReasoning = reasoningChoice ?? (model === savedModel?.modelId ? savedModel?.reasoningEffort : undefined);
  const selection = model ? { provider, modelId: model } : undefined;
  const reasoningOptions = getProjectReasoningEfforts(selection);
  const reasoningEffort = selectAgentReasoningEffort(selection, requestedReasoning);
  const modelOptions = getCodexModelOptions(getCodexModelOptions(codexModels, savedModel?.modelId), model);
  return { provider, model, modelOptions, reasoningOptions, reasoningEffort };
}
