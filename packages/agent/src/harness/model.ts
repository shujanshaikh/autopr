import type { PatchOperation } from "@autopr/shared/patch";
import type { LanguageModel, LanguageModelUsage, streamText, Tool } from "ai";
import type { Effect } from "effect";

import type { PatchResult } from "./patch";
import type { ModelFamily } from "./system-prompt";

export type ReasoningLevel = "none" | "low" | "medium" | "high" | "xhigh" | "max";

export type ProviderOptions = NonNullable<Parameters<typeof streamText>[0]["providerOptions"]>;

export interface HarnessModel {
  readonly model: LanguageModel;
  readonly family?: ModelFamily | undefined;
  readonly inputLimit?: number | undefined;
  readonly reasoning?: ReasoningLevel | undefined;
  readonly providerOptions?: ProviderOptions | undefined;
  readonly summaryOptions?: ProviderOptions | undefined;
  readonly instructionOptions?: ProviderOptions | undefined;
  readonly questionOptions?: ProviderOptions | undefined;
  readonly historyOptions?: ProviderOptions | undefined;
  readonly patchTool?: ((apply: (operation: PatchOperation) => Promise<PatchResult>) => Tool) | undefined;
  readonly onUsage?: ((usage: LanguageModelUsage) => Effect.Effect<void>) | undefined;
}

export interface LoopUsage {
  readonly modelCalls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly contextTokens: number;
}

export const emptyUsage: LoopUsage =
  { modelCalls: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, contextTokens: 0 };

export const addModelUsage = (total: LoopUsage, usage: LanguageModelUsage): LoopUsage => ({
  ...total,
  inputTokens: total.inputTokens + (usage.inputTokens ?? 0),
  outputTokens: total.outputTokens + (usage.outputTokens ?? 0),
  cachedInputTokens: total.cachedInputTokens + (usage.inputTokenDetails?.cacheReadTokens ?? 0),
  cacheWriteTokens: total.cacheWriteTokens + (usage.inputTokenDetails?.cacheWriteTokens ?? 0),
});
