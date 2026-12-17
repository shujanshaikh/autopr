import {
  AGENT_PROVIDERS,
  isAgentProvider,
  isReasoningEffort,
  type AgentProvider,
  type ReasoningEffort,
} from "./projectSettings";

export const PROVIDER_LABELS: Record<AgentProvider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
};

const CATALOG_SOURCES: Record<AgentProvider, { key: string; credential: string; idPrefix: string }> = {
  anthropic: { key: "claude-code", credential: "anthropic-api-key", idPrefix: "claude-" },
  openai: { key: "codex", credential: "openai-api-key", idPrefix: "" },
};

export type CatalogModel = {
  chatgpt?: boolean;
  id: string;
  label: string;
  reasoningEfforts: readonly ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort;
};

const GPT_6_1_TERRA: CatalogModel = {
  id: "gpt-6.1-terra",
  label: "GPT-6.1 Terra",
  reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
  defaultReasoningEffort: "medium",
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

function parseModel(value: unknown, source: (typeof CATALOG_SOURCES)[AgentProvider]): { listedAs: string; model: CatalogModel } | undefined {
  const entry = record(value);
  const listedAs = text(entry?.id);
  const id = text(entry?.sdkId) ?? listedAs;
  const credentials = Array.isArray(entry?.credentialIds) ? entry.credentialIds : [];
  if (!listedAs || !id?.startsWith(source.idPrefix) || !credentials.includes(source.credential)) return undefined;
  const effort = record(entry?.reasoningEffort);
  const supported = Array.isArray(effort?.supported) ? effort.supported.filter(isReasoningEffort) : [];
  return {
    listedAs,
    model: {
      id,
      label: text(entry?.label) ?? id,
      reasoningEfforts: supported,
      ...(isReasoningEffort(effort?.default) && supported.includes(effort.default) ? { defaultReasoningEffort: effort.default } : {}),
    },
  };
}

function withTerra(openai: ProviderModels): ProviderModels {
  const { models } = openai;
  if (models.length === 0 || models.some((model) => model.id === GPT_6_1_TERRA.id)) return openai;
  const sol = models.findIndex((model) => model.id === "gpt-6.1-sol");
  const at = sol < 0 ? models.length : sol;
  return { ...openai, models: [...models.slice(0, at), GPT_6_1_TERRA, ...models.slice(at)] };
}

export function parseModelCatalog(value: unknown): ModelCatalog {
  const providers = record(value);
  const parse = (provider: AgentProvider): ProviderModels => {
    const source = CATALOG_SOURCES[provider];
    const entry = record(providers?.[source.key]);
    const listed = (Array.isArray(entry?.models) ? entry.models : []).flatMap((model) => parseModel(model, source) ?? []);
    const models = listed.map(({ model }) => model).filter((model, index, all) => all.findIndex((other) => other.id === model.id) === index);
    const idOf = (listedAs: unknown) => listed.find((candidate) => candidate.listedAs === listedAs)?.model.id;
    return { defaultModel: idOf(entry?.default) ?? models[0]?.id, utilityModel: idOf(entry?.utility), models };
  };
  return { anthropic: parse("anthropic"), openai: withTerra(parse("openai")) };
}

export function catalogModel(catalog: Partial<ModelCatalog> | undefined, provider: AgentProvider, modelId: string | undefined) {
  const models = catalog?.[provider];
  return models?.models.find((model) => model.id === (modelId ?? models.defaultModel));
}

export function agentModelKey(selection: AgentModelSelection) {
  return `${selection.provider}:${selection.modelId}`;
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
  if (!option) return isReasoningEffort(requested) ? requested : undefined;
  if (isReasoningEffort(requested) && option.reasoningEfforts.includes(requested)) return requested;
  return option.defaultReasoningEffort;
}

export function formatAgentModelLabel(option: Pick<AgentModelOption, "label" | "provider"> | undefined) {
  return option ? option.label : "No model";
}

export function formatReasoningEffort(value: ReasoningEffort) {
  return value === "xhigh" ? "Extra high" : value.charAt(0).toUpperCase() + value.slice(1);
}

export { isAgentProvider };
