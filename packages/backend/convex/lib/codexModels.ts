export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;

export type CodexReasoningEffort = (typeof REASONING_EFFORTS)[number];

const STANDARD_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
const MAX_EFFORTS = [...STANDARD_EFFORTS, "max"] as const;

const CHATGPT_CONTEXT_LIMIT = 272_000;
const LONG_CONTEXT_LIMIT = 500_000;
const UNKNOWN_CONTEXT_LIMIT = 128_000;

type CodexModel = {
  id: string;
  label: string;
  contextLimit: number;
  reasoningEfforts: readonly CodexReasoningEffort[];
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
};

const CODEX_MODELS: readonly CodexModel[] = [
  { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", contextLimit: LONG_CONTEXT_LIMIT, reasoningEfforts: MAX_EFFORTS },
  { id: "gpt-6.2-astra", label: "GPT-6.2-Astra", contextLimit: CHATGPT_CONTEXT_LIMIT, reasoningEfforts: MAX_EFFORTS },
  { id: "gpt-6.1-terra", label: "GPT-6.1-Terra", contextLimit: LONG_CONTEXT_LIMIT, reasoningEfforts: MAX_EFFORTS },
  { id: "gpt-6.1-sol", label: "GPT-6.1-Sol", contextLimit: LONG_CONTEXT_LIMIT, reasoningEfforts: MAX_EFFORTS },
  { id: "gpt-6-sol", label: "GPT-6-Sol", contextLimit: CHATGPT_CONTEXT_LIMIT, reasoningEfforts: MAX_EFFORTS },
  { id: "gpt-6-astra", label: "GPT-6-Astra", contextLimit: CHATGPT_CONTEXT_LIMIT, reasoningEfforts: MAX_EFFORTS },
  { id: "gpt-6-luna", label: "GPT-6-Luna", contextLimit: CHATGPT_CONTEXT_LIMIT, reasoningEfforts: MAX_EFFORTS },
  { id: "gpt-5.6-sol", label: "GPT-5.6-Sol", contextLimit: CHATGPT_CONTEXT_LIMIT, reasoningEfforts: MAX_EFFORTS },
  { id: "gpt-5.6-terra", label: "GPT-5.6-Terra", contextLimit: CHATGPT_CONTEXT_LIMIT, reasoningEfforts: MAX_EFFORTS },
  { id: "gpt-5.6-luna", label: "GPT-5.6-Luna", contextLimit: CHATGPT_CONTEXT_LIMIT, reasoningEfforts: MAX_EFFORTS },
  {
    id: "gpt-5.5",
    label: "GPT-5.5",
    contextLimit: CHATGPT_CONTEXT_LIMIT,
    reasoningEfforts: STANDARD_EFFORTS,
    cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
  },
  {
    id: "gpt-5.4",
    label: "GPT-5.4",
    contextLimit: CHATGPT_CONTEXT_LIMIT,
    reasoningEfforts: STANDARD_EFFORTS,
    cost: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
  },
  {
    id: "gpt-5.4-mini",
    label: "GPT-5.4-Mini",
    contextLimit: CHATGPT_CONTEXT_LIMIT,
    reasoningEfforts: STANDARD_EFFORTS,
    cost: { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0 },
  },
  { id: "gpt-5.3-codex-spark", label: "GPT-5.3-Codex-Spark", contextLimit: 128_000, reasoningEfforts: STANDARD_EFFORTS },
];

export const DEFAULT_CODEX_MODEL = "gpt-6.2-sol";
export const DEFAULT_CODEX_REASONING_EFFORT: CodexReasoningEffort = "low";
const HIDDEN_CODEX_MODEL_IDS = new Set(["codex-auto-review"]);

export function getCodexModel(modelId: string | undefined): CodexModel | undefined {
  return CODEX_MODELS.find((model) => model.id === modelId);
}

export function getCodexContextLimit(modelId: string | undefined) {
  return getCodexModel(modelId)?.contextLimit ?? UNKNOWN_CONTEXT_LIMIT;
}

export function getCodexReasoningEfforts(modelId: string | undefined): readonly CodexReasoningEffort[] {
  return getCodexModel(modelId)?.reasoningEfforts ?? STANDARD_EFFORTS;
}

export function replaceLegacyUltra<T extends string | undefined>(effort: T) {
  return effort === "ultra" ? "max" : effort;
}

export function isCodexReasoningEffortForModel(
  modelId: string | undefined,
  value: unknown,
): value is CodexReasoningEffort {
  return typeof value === "string" && getCodexReasoningEfforts(modelId).includes(value as CodexReasoningEffort);
}

export function normalizeCodexModelId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const modelId = value.trim();
  return modelId.length > 0 ? modelId : undefined;
}

export function normalizeCodexModelList(models: readonly string[] | undefined): string[] {
  const normalized = new Set<string>();
  for (const model of models ?? []) {
    const modelId = normalizeCodexModelId(model);
    if (modelId && !HIDDEN_CODEX_MODEL_IDS.has(modelId)) normalized.add(modelId);
  }
  return [...normalized];
}

export function selectCodexModel(
  availableModels: readonly string[] | undefined,
  requestedModel?: string,
): string | undefined {
  const models = normalizeCodexModelList(availableModels);
  const requested = normalizeCodexModelId(requestedModel);
  if (requested && (models.length === 0 || models.includes(requested))) return requested;
  if (models.includes(DEFAULT_CODEX_MODEL)) return DEFAULT_CODEX_MODEL;
  return models[0];
}

export function formatCodexModelLabel(modelId: string | undefined) {
  const normalized = normalizeCodexModelId(modelId);
  if (!normalized) return "Auto model";
  return getCodexModel(normalized)?.label ?? normalized;
}

export function formatReasoningEffort(value: CodexReasoningEffort) {
  return value === "xhigh" ? "Extra high" : value.charAt(0).toUpperCase() + value.slice(1);
}
