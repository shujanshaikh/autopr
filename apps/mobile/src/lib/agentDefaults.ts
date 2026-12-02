import {
  agentModelKey,
  selectAgentModel,
  selectAgentReasoningEffort,
  type AgentModelOption,
} from "@autopr/backend/convex/lib/agentModels";
import { storedModelSelection, type ProjectSettings } from "@autopr/backend/convex/lib/projectSettings";

export function resolveAgentDefaults({ savedModel, modelChoice, reasoningChoice, options }: {
  savedModel?: ProjectSettings["model"];
  modelChoice?: string;
  reasoningChoice?: string;
  options: readonly AgentModelOption[];
}) {
  const saved = storedModelSelection(savedModel);
  const selected = selectAgentModel(options, options.find((option) => option.key === modelChoice) ?? saved);
  const isSaved = Boolean(saved && selected && agentModelKey(saved) === selected.key);
  const reasoningEffort = selectAgentReasoningEffort(
    selected,
    reasoningChoice ?? (isSaved ? saved?.reasoningEffort : undefined),
  );
  return {
    provider: selected?.provider,
    model: selected?.modelId,
    modelKey: selected?.key,
    modelLabel: selected?.label ?? "Auto model",
    modelOptions: options,
    reasoningOptions: selected?.reasoningEfforts ?? [],
    defaultReasoningEffort: selected?.defaultReasoningEffort,
    reasoningEffort,
  };
}
