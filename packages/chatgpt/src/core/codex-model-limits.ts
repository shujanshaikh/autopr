/**
 * Context windows in the ChatGPT-backed Codex model catalog. These differ from
 * the public OpenAI API limits: the Codex backend caps these models at 272k.
 */
export const CHATGPT_CODEX_MODEL_LIMITS = {
  "gpt-6-sol": { contextWindowTokens: 272_000 },
  "gpt-6-astra": { contextWindowTokens: 272_000 },
  "gpt-6-luna": { contextWindowTokens: 272_000 },
  "gpt-5.6-sol": { contextWindowTokens: 272_000 },
  "gpt-5.6-terra": { contextWindowTokens: 272_000 },
  "gpt-5.6-luna": { contextWindowTokens: 272_000 },
} as const;
