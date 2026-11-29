import { CLAUDE_CONTEXT_LIMIT, formatClaudeModelLabel, selectClaudeModel } from "./claudeModels";
import {
  DEFAULT_CODEX_REASONING_EFFORT,
  formatCodexModelLabel,
  getCodexContextLimit,
  normalizeCodexModelList,
  replaceLegacyUltra,
  selectCodexModel,
  type CodexReasoningEffort,
} from "./codexModels";
import { formatGrokModelLabel, getGrokContextLimit, normalizeGrokModelList, selectGrokModel } from "./grokModels";
import { AGENT_PROVIDERS, getProjectReasoningEfforts, type AgentProvider } from "./projectSettings";

export type AgentModelSelection = {
  provider: AgentProvider;
  modelId: string;
};

export type AgentModelOption = AgentModelSelection & {
  key: string;
  label: string;
};

export function isAgentProvider(value: unknown): value is AgentProvider {
  return typeof value === "string" && AGENT_PROVIDERS.includes(value as AgentProvider);
}

export function agentModelKey(selection: AgentModelSelection) {
  return `${selection.provider}:${selection.modelId}`;
}

export function getAgentModelOptions(options: {
  codexModels?: readonly string[];
  grokModels?: readonly string[];
  claudeModels?: readonly string[];
}) {
  return [
    ...normalizeCodexModelList(options.codexModels).map((modelId) => modelOption("openai-codex", modelId)),
    ...normalizeGrokModelList(options.grokModels).map((modelId) => modelOption("xai", modelId)),
    ...(options.claudeModels ?? []).map((modelId) => modelOption("anthropic", modelId)),
  ];
}

export function selectAgentModel(
  options: readonly AgentModelOption[],
  requested?: Partial<AgentModelSelection>,
): AgentModelSelection | undefined {
  const exact = requested?.provider && requested.modelId
    ? options.find((option) => option.provider === requested.provider && option.modelId === requested.modelId)
    : undefined;
  if (exact) return { provider: exact.provider, modelId: exact.modelId };

  if (requested?.provider) {
    const providerDefault = selectProviderModel(options, requested.provider);
    if (providerDefault) return providerDefault;
  }

  const codexDefault = selectProviderModel(options, "openai-codex");
  return codexDefault ?? selectProviderModel(options, "xai") ?? selectProviderModel(options, "anthropic");
}

export function selectAgentReasoningEffort(
  selection: AgentModelSelection | undefined,
  requested: string | undefined,
): CodexReasoningEffort | undefined {
  const efforts = getProjectReasoningEfforts(selection);
  const effort = replaceLegacyUltra(requested);
  if (isAgentReasoningEffortSupported(selection, effort)) return effort;
  if (selection && selection.provider !== "openai-codex" && efforts.includes("high")) return "high";
  return efforts.includes(DEFAULT_CODEX_REASONING_EFFORT) ? DEFAULT_CODEX_REASONING_EFFORT : efforts[0];
}

export function isAgentReasoningEffortSupported(
  selection: AgentModelSelection | undefined,
  requested: unknown,
): requested is CodexReasoningEffort {
  return typeof requested === "string"
    && getProjectReasoningEfforts(selection).includes(requested as CodexReasoningEffort);
}

export function getAgentContextLimit(selection: AgentModelSelection | undefined) {
  if (!selection) return 128_000;
  if (selection.provider === "anthropic") return CLAUDE_CONTEXT_LIMIT;
  return selection.provider === "openai-codex"
    ? getCodexContextLimit(selection.modelId)
    : getGrokContextLimit(selection.modelId);
}

export function formatAgentModelLabel(selection: AgentModelSelection | undefined) {
  if (!selection) return "Auto model";
  if (selection.provider === "anthropic") return formatClaudeModelLabel(selection.modelId);
  return selection.provider === "openai-codex"
    ? formatCodexModelLabel(selection.modelId)
    : formatGrokModelLabel(selection.modelId);
}

function modelOption(provider: AgentProvider, modelId: string): AgentModelOption {
  const selection = { provider, modelId };
  return {
    ...selection,
    key: agentModelKey(selection),
    label: formatAgentModelLabel(selection),
  };
}

function selectProviderModel(options: readonly AgentModelOption[], provider: AgentProvider) {
  const providerOptions = options.filter((option) => option.provider === provider);
  if (providerOptions.length === 0) return undefined;
  const modelIds = providerOptions.map((option) => option.modelId);
  const selectedModel = provider === "openai-codex"
    ? selectCodexModel(modelIds)
    : provider === "xai" ? selectGrokModel(modelIds) : selectClaudeModel(modelIds);
  return selectedModel ? { provider, modelId: selectedModel } : undefined;
}
