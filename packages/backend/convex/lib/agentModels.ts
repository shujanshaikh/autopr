import {
  AGENT_PROVIDERS,
  isAgentProvider,
  isReasoningEffort,
  storedAgentProvider,
  type AgentProvider,
  type ReasoningEffort,
} from "./projectSettings";

export const PROVIDER_LABELS: Record<AgentProvider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
};

const CATALOG_SOURCES: Record<AgentProvider, { key: string; credential: string; apiIdPrefix: string }> = {
  anthropic: { key: "claude-code", credential: "anthropic-api-key", apiIdPrefix: "claude-" },
  openai: { key: "codex", credential: "openai-api-key", apiIdPrefix: "" },
};

export type CatalogModel = {
  id: string;
  apiId: string;
  label: string;
  reasoningEfforts: readonly ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort;
};

export type ProviderModels = {
  defaultModel?: string;
  utilityModel?: string;
  models: readonly CatalogModel[];
};

export type ModelCatalog = Record<AgentProvider, ProviderModels>;

export type AgentModelSelection = {
  provider: AgentProvider;
  modelId: string;
};

export type AgentModelOption = AgentModelSelection & CatalogModel & {
  key: string;
  isDefault: boolean;
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

function parseModel(value: unknown, source: (typeof CATALOG_SOURCES)[AgentProvider]): CatalogModel | undefined {
  const model = record(value);
  const id = text(model?.id);
  const apiId = text(model?.sdkId) ?? id;
  const credentials = Array.isArray(model?.credentialIds) ? model.credentialIds : [];
  if (!id || !apiId?.startsWith(source.apiIdPrefix) || !credentials.includes(source.credential)) return undefined;
  const effort = record(model?.reasoningEffort);
  const supported = Array.isArray(effort?.supported) ? effort.supported.filter(isReasoningEffort) : [];
  return {
    id,
    apiId,
    label: text(model?.label) ?? id,
    reasoningEfforts: supported,
    ...(isReasoningEffort(effort?.default) && supported.includes(effort.default) ? { defaultReasoningEffort: effort.default } : {}),
  };
}

export function parseModelCatalog(value: unknown): ModelCatalog {
  const providers = record(value);
  const parse = (provider: AgentProvider): ProviderModels => {
    const source = CATALOG_SOURCES[provider];
    const entry = record(providers?.[source.key]);
    const models = (Array.isArray(entry?.models) ? entry.models : []).flatMap((model) => parseModel(model, source) ?? []);
    const known = (id: unknown) => models.some((model) => model.id === id) ? text(id) : undefined;
    return { defaultModel: known(entry?.default) ?? models[0]?.id, utilityModel: known(entry?.utility), models };
  };
  return { anthropic: parse("anthropic"), openai: parse("openai") };
}

export function catalogModel(catalog: ModelCatalog | undefined, provider: AgentProvider, modelId: string | undefined) {
  const models = catalog?.[provider];
  return models?.models.find((model) => model.id === (modelId ?? models.defaultModel));
}

export function agentModelKey(selection: AgentModelSelection) {
  return `${selection.provider}:${selection.modelId}`;
}

export function storedModelKey(key: string) {
  const separator = key.indexOf(":");
  const provider = separator > 0 ? storedAgentProvider(key.slice(0, separator)) : undefined;
  return provider ? `${provider}:${key.slice(separator + 1)}` : key;
}

export function getAgentModelOptions(catalog: ModelCatalog | undefined, providers: readonly AgentProvider[] = AGENT_PROVIDERS) {
  if (!catalog) return [];
  return AGENT_PROVIDERS.filter((provider) => providers.includes(provider)).flatMap((provider) =>
    catalog[provider].models.map((model): AgentModelOption => ({
      ...model,
      provider,
      modelId: model.id,
      key: agentModelKey({ provider, modelId: model.id }),
      isDefault: model.id === catalog[provider].defaultModel,
    })));
}

export function selectAgentModel(
  options: readonly AgentModelOption[],
  requested?: Partial<AgentModelSelection>,
): AgentModelOption | undefined {
  const ofProvider = (provider: AgentProvider | undefined) => options.filter((option) => option.provider === provider);
  const preferred = (candidates: readonly AgentModelOption[]) =>
    candidates.find((option) => option.isDefault) ?? candidates[0];
  return options.find((option) => option.provider === requested?.provider && option.modelId === requested.modelId)
    ?? preferred(ofProvider(requested?.provider))
    ?? preferred(options);
}

export function selectAgentReasoningEffort(
  option: Pick<AgentModelOption, "reasoningEfforts" | "defaultReasoningEffort"> | undefined,
  requested: string | undefined,
): ReasoningEffort | undefined {
  const effort = requested === "ultra" ? "max" : requested;
  if (!option) return isReasoningEffort(effort) ? effort : undefined;
  if (isReasoningEffort(effort) && option.reasoningEfforts.includes(effort)) return effort;
  return option.defaultReasoningEffort;
}

export function formatAgentModelLabel(option: Pick<AgentModelOption, "label" | "provider"> | undefined) {
  return option ? option.label : "No model";
}

export function formatReasoningEffort(value: ReasoningEffort) {
  return value === "xhigh" ? "Extra high" : value.charAt(0).toUpperCase() + value.slice(1);
}

export { isAgentProvider };
