import {
  AGENT_PROVIDERS,
  isAgentProvider,
  isReasoningEffort,
  REASONING_EFFORTS,
  type AgentProvider,
  type ReasoningEffort,
} from "./projectSettings";
import { MODEL_PROVIDERS } from "./modelProviders";

export const PROVIDER_LABELS = Object.fromEntries(
  AGENT_PROVIDERS.map((provider) => [provider, MODEL_PROVIDERS[provider].label]),
) as Record<AgentProvider, string>;

type CatalogSource = { key: string; credential: string; idPrefix: string; vendorKey?: string };

const CATALOG_SOURCES = {
  anthropic: { key: "claude-code", credential: "anthropic-api-key", idPrefix: "claude-" },
  openai: { key: "codex", credential: "openai-api-key", idPrefix: "" },
  google: { key: "pi", credential: "gemini-api-key", idPrefix: "gemini-", vendorKey: "antigravity" },
} satisfies Partial<Record<AgentProvider, CatalogSource>>;

type CuratedProvider = keyof typeof CATALOG_SOURCES;

const RETIRED_MODELS: ReadonlySet<string> = new Set(["gemini-4-argon"]);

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

const GEMINI_HELIUM: CatalogModel = {
  id: "gemini-helium",
  label: "Gemini Helium",
  reasoningEfforts: ["low", "medium", "high", "xhigh"],
  defaultReasoningEffort: "high",
};

export type ProviderModels = {
  defaultModel?: string;
  utilityModel?: string;
  models: readonly CatalogModel[];
};

export type ModelCatalog = Partial<Record<AgentProvider, ProviderModels>>;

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

function parseEfforts(value: unknown) {
  const effort = record(value);
  const supported = Array.isArray(effort?.supported) ? effort.supported.filter(isReasoningEffort) : [];
  return { supported, preferred: isReasoningEffort(effort?.default) && supported.includes(effort.default) ? effort.default : undefined };
}

function parseModel(value: unknown, source: CatalogSource, vendorModels: readonly unknown[]): { listedAs: string; model: CatalogModel } | undefined {
  const entry = record(value);
  const listedAs = text(entry?.id);
  const id = text(entry?.sdkId) ?? listedAs;
  const credentials = Array.isArray(entry?.credentialIds) ? entry.credentialIds : [];
  if (!listedAs || !id?.startsWith(source.idPrefix) || !credentials.includes(source.credential) || RETIRED_MODELS.has(id)) return undefined;
  const listed = parseEfforts(entry?.reasoningEffort);
  const vendor = parseEfforts(record(vendorModels.find((model) => record(model)?.id === id))?.reasoningEffort);
  const defaultReasoningEffort = vendor.preferred ?? listed.preferred;
  return {
    listedAs,
    model: {
      id,
      label: text(entry?.label) ?? id,
      reasoningEfforts: vendor.supported.length > 0
        ? REASONING_EFFORTS.filter((effort) => listed.supported.includes(effort) || vendor.supported.includes(effort))
        : listed.supported,
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    },
  };
}

function withUnlisted(provider: ProviderModels, unlisted: CatalogModel, before: string): ProviderModels {
  const { models } = provider;
  if (models.length === 0 || models.some((model) => model.id === unlisted.id)) return provider;
  const found = models.findIndex((model) => model.id === before);
  const at = found < 0 ? models.length : found;
  return { ...provider, models: [...models.slice(0, at), unlisted, ...models.slice(at)] };
}

export function parseModelCatalog(value: unknown): Record<CuratedProvider, ProviderModels> {
  const providers = record(value);
  const parse = (provider: CuratedProvider): ProviderModels => {
    const source: CatalogSource = CATALOG_SOURCES[provider];
    const entry = record(providers?.[source.key]);
    const vendor = source.vendorKey ? record(providers?.[source.vendorKey]) : undefined;
    const vendorModels = Array.isArray(vendor?.models) ? vendor.models : [];
    const choices = source.vendorKey ? vendor : entry;
    const listed = (Array.isArray(entry?.models) ? entry.models : []).flatMap((model) => parseModel(model, source, vendorModels) ?? []);
    const models = listed.map(({ model }) => model).filter((model, index, all) => all.findIndex((other) => other.id === model.id) === index);
    const idOf = (listedAs: unknown) => listed.find((candidate) => candidate.listedAs === listedAs || candidate.model.id === listedAs)?.model.id;
    return { defaultModel: idOf(choices?.default) ?? models[0]?.id, utilityModel: idOf(choices?.utility), models };
  };
  return {
    anthropic: parse("anthropic"),
    openai: withUnlisted(parse("openai"), GPT_6_1_TERRA, "gpt-6.1-sol"),
    google: withUnlisted(parse("google"), GEMINI_HELIUM, "gemini-4-hydrogen"),
  };
}

export function catalogModel(catalog: ModelCatalog | undefined, provider: AgentProvider, modelId: string | undefined) {
  const models = catalog?.[provider];
  return models?.models.find((model) => model.id === (modelId ?? models.defaultModel));
}

export function agentModelKey(selection: AgentModelSelection) {
  return `${selection.provider}:${selection.modelId}`;
}

export function getAgentModelOptions(catalog: ModelCatalog | undefined, providers: readonly AgentProvider[] = AGENT_PROVIDERS) {
  if (!catalog) return [];
  return AGENT_PROVIDERS.filter((provider) => providers.includes(provider)).flatMap((provider) =>
    (catalog[provider]?.models ?? []).map((model): AgentModelOption => ({
      ...model,
      provider,
      modelId: model.id,
      key: agentModelKey({ provider, modelId: model.id }),
      isDefault: model.id === catalog[provider]?.defaultModel,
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
