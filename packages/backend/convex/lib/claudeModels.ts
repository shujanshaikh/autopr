export const CLAUDE_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export type ClaudeReasoningEffort = (typeof CLAUDE_REASONING_EFFORTS)[number];

const CLAUDE_MODELS = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2" },
  { id: "claude-fable-5-1", label: "Claude Fable 5.1" },
] as const;

export const CLAUDE_MODEL_IDS: readonly string[] = CLAUDE_MODELS.map((model) => model.id);

export const CLAUDE_CONTEXT_LIMIT = 1_000_000;

const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5";

export function selectClaudeModel(models: readonly string[]): string | undefined {
  return models.includes(DEFAULT_CLAUDE_MODEL) ? DEFAULT_CLAUDE_MODEL : models[0];
}

export function formatClaudeModelLabel(modelId: string) {
  return CLAUDE_MODELS.find((model) => model.id === modelId)?.label ?? modelId;
}
