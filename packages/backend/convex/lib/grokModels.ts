/**
 * The Grok models Autopr knows. A SuperGrok account lists the models it can
 * use; one missing here still works, with a conservative context limit and no
 * reasoning effort.
 */

export const GROK_REASONING_EFFORTS = ["low", "medium", "high"] as const;

export type GrokReasoningEffort = (typeof GROK_REASONING_EFFORTS)[number];

// OpenCode keeps provider availability separate from OAuth and sources its
// xAI catalog from models.opencode.ai. Keep a local, harness-compatible
// snapshot so a successful login never appears disconnected merely because
// xAI's API-key-oriented /models endpoint rejects a subscription token.
export const GROK_FALLBACK_MODELS = [
  "grok-4.5",
  "grok-build-0.1",
  "grok-4.20-0309-reasoning",
  "grok-4.20-0309-non-reasoning",
  "grok-4.3",
  "grok-4",
  "grok-code-fast-1",
  "grok-3-mini",
] as const;

/** Picked in this order when the account offers them and nothing else was asked for. */
const PREFERRED_GROK_MODELS = ["grok-4.5", "grok-build-0.1", "grok-code-fast-1", "grok-4"];

export function getGrokContextLimit(modelId: string) {
  if (/grok-4\.(?:20|3)/i.test(modelId)) return 1_000_000;
  if (/grok-4\.5/i.test(modelId) || modelId.toLowerCase() === "grok-build-latest") return 500_000;
  if (/grok-4(?:$|-)/i.test(modelId)) return 256_000;
  if (/grok-(?:build|code)/i.test(modelId)) return 256_000;
  return 128_000;
}

export function getGrokReasoningEfforts(modelId: string): readonly GrokReasoningEffort[] {
  const id = modelId.toLowerCase();
  if (id.includes("non-reasoning")) return [];
  if (id.includes("grok-4.5") || id.includes("grok-4.3") || id.includes("grok-4.20")) return GROK_REASONING_EFFORTS;
  return id.includes("grok-3-mini") ? ["low", "high"] : [];
}

/** An account's model list, trimmed and deduplicated. */
export function normalizeGrokModelList(models: readonly string[] | undefined): string[] {
  const normalized = new Set<string>();
  for (const model of models ?? []) {
    const modelId = model.trim();
    if (modelId) normalized.add(modelId);
  }
  return [...normalized];
}

/** The account's preferred model, else its first. */
export function selectGrokModel(models: readonly string[]): string | undefined {
  return PREFERRED_GROK_MODELS.find((modelId) => models.includes(modelId)) ?? models[0];
}

export function formatGrokModelLabel(modelId: string) {
  return modelId
    .split("-")
    .map((part) => part.toLowerCase() === "grok" ? "Grok" : part)
    .join("-");
}
