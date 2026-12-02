import {
  AGENT_PROVIDERS,
  isAgentProvider,
  isReasoningEffort,
  type AgentProvider,
  type ReasoningEffort,
} from "./projectSettings";

export const HARNESS_LABELS: Record<AgentProvider, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
};

export const HARNESS_KEYS = {
  "claude-code": { name: "anthropic", env: "ANTHROPIC_API_KEY", label: "Anthropic" },
  codex: { name: "openai", env: "OPENAI_API_KEY", label: "OpenAI" },
} as const satisfies Record<AgentProvider, { name: string; env: string; label: string }>;

export type HarnessKeyName = (typeof HARNESS_KEYS)[AgentProvider]["name"];

const API_KEY_CREDENTIALS: Record<AgentProvider, string> = {
  "claude-code": "anthropic-api-key",
  codex: "openai-api-key",
};

export type HarnessModel = {
  id: string;
  label: string;
  reasoningEfforts: readonly ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort;
};

export type HarnessModels = {
  defaultModel?: string;
  utilityModel?: string;
  models: readonly HarnessModel[];
};

export type HarnessCatalog = Record<AgentProvider, HarnessModels>;

export type AgentModelSelection = {
  provider: AgentProvider;
  modelId: string;
};

export type AgentModelOption = AgentModelSelection & HarnessModel & {
  key: string;
  isDefault: boolean;
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

function parseModel(value: unknown, credential: string): HarnessModel | undefined {
  const model = record(value);
  const id = text(model?.id);
  const credentials = Array.isArray(model?.credentialIds) ? model.credentialIds : [];
  if (!id || !credentials.includes(credential)) return undefined;
  const effort = record(model?.reasoningEffort);
  const supported = Array.isArray(effort?.supported) ? effort.supported.filter(isReasoningEffort) : [];
  return {
    id,
    label: text(model?.label) ?? id,
    reasoningEfforts: supported,
    ...(isReasoningEffort(effort?.default) && supported.includes(effort.default) ? { defaultReasoningEffort: effort.default } : {}),
  };
}

export function parseHarnessCatalog(value: unknown): HarnessCatalog {
  const providers = record(value);
  const parse = (provider: AgentProvider): HarnessModels => {
    const entry = record(providers?.[provider]);
    const models = (Array.isArray(entry?.models) ? entry.models : [])
      .flatMap((model) => parseModel(model, API_KEY_CREDENTIALS[provider]) ?? []);
    const known = (id: unknown) => models.some((model) => model.id === id) ? text(id) : undefined;
    return { defaultModel: known(entry?.default) ?? models[0]?.id, utilityModel: known(entry?.utility), models };
  };
  return { "claude-code": parse("claude-code"), codex: parse("codex") };
}

export function agentModelKey(selection: AgentModelSelection) {
  return `${selection.provider}:${selection.modelId}`;
}

export function getAgentModelOptions(catalog: HarnessCatalog | undefined, harnesses: readonly AgentProvider[] = AGENT_PROVIDERS) {
  if (!catalog) return [];
  return AGENT_PROVIDERS.filter((provider) => harnesses.includes(provider)).flatMap((provider) =>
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
  const harness = (provider: AgentProvider | undefined) => options.filter((option) => option.provider === provider);
  const fromHarness = (candidates: readonly AgentModelOption[]) =>
    candidates.find((option) => option.isDefault) ?? candidates[0];
  return options.find((option) => option.provider === requested?.provider && option.modelId === requested.modelId)
    ?? fromHarness(harness(requested?.provider))
    ?? fromHarness(options);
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
  return option ? option.label : "Auto model";
}

export function formatReasoningEffort(value: ReasoningEffort) {
  return value === "xhigh" ? "Extra high" : value.charAt(0).toUpperCase() + value.slice(1);
}

export { isAgentProvider };
