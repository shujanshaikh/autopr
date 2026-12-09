import type { PatchOperation } from "@autopr/shared/patch";
import {
  isStepCount,
  smoothStream,
  streamText,
  toUIMessageStream,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type StopCondition,
  type Tool,
  type ToolSet,
  type UIMessageChunk,
} from "ai";

import { replyText } from "./compaction";
import type { PatchResult } from "./patch";
import type { ModelFamily } from "./system-prompt";

export type ReasoningLevel = "none" | "low" | "medium" | "high" | "xhigh" | "max";

type ProviderOptions = NonNullable<Parameters<typeof streamText>[0]["providerOptions"]>;

export interface HarnessModel {
  readonly model: LanguageModel;
  readonly family?: ModelFamily | undefined;
  readonly reasoning?: ReasoningLevel | undefined;
  readonly providerOptions?: ProviderOptions | undefined;
  readonly instructionOptions?: ProviderOptions | undefined;
  readonly patchTool?: ((apply: (operation: PatchOperation) => Promise<PatchResult>) => Tool) | undefined;
  readonly withEffort?: ((effort: ReasoningLevel) => HarnessModel) | undefined;
  readonly onUsage?: ((usage: LanguageModelUsage) => void) | undefined;
}

export interface HarnessLoopOptions {
  readonly model: HarnessModel;
  readonly instructions: string;
  readonly messages: ModelMessage[];
  readonly tools: ToolSet;
  readonly signal?: AbortSignal | undefined;
  readonly stopAt?: number | undefined;
  readonly maxSteps?: number | undefined;
}

export interface LoopUsage {
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  contextTokens: number;
}

export type HarnessLoopEnd =
  | { readonly status: "finished" }
  | { readonly status: "out-of-time" }
  | { readonly status: "failed"; readonly error: unknown };

export const MAX_TURN_STEPS = 400;
export const MAX_HELPER_STEPS = 100;
const RECENT_MESSAGES = 12;

const CUT_SHORT: Record<string, string> = {
  error: "The model ended its reply with an error.",
  length: "The model's reply was cut off at its output limit before it finished. Send a message to continue.",
  "content-filter": "The provider's content filter stopped the model's reply.",
};

export const emptyUsage = (): LoopUsage =>
  ({ modelCalls: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, contextTokens: 0 });

function addStep(total: LoopUsage, usage: LanguageModelUsage) {
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  total.modelCalls += 1;
  total.inputTokens += input;
  total.outputTokens += output;
  total.cachedInputTokens += usage.inputTokenDetails?.cacheReadTokens ?? 0;
  total.cacheWriteTokens += usage.inputTokenDetails?.cacheWriteTokens ?? 0;
  total.contextTokens = input + output;
}

export function addUsage(total: LoopUsage, other: LoopUsage) {
  total.modelCalls += other.modelCalls;
  total.inputTokens += other.inputTokens;
  total.outputTokens += other.outputTokens;
  total.cachedInputTokens += other.cachedInputTokens;
  total.cacheWriteTokens += other.cacheWriteTokens;
}

export function meteredModel(model: HarnessModel, onUsage: (usage: LanguageModelUsage) => void): HarnessModel {
  const { withEffort } = model;
  return {
    ...model,
    onUsage,
    ...(withEffort ? { withEffort: (effort: ReasoningLevel) => meteredModel(withEffort(effort), onUsage) } : {}),
  };
}

export function pruneToolTraffic(messages: readonly ModelMessage[], keep = RECENT_MESSAGES): ModelMessage[] {
  let boundary = Math.max(0, messages.length - keep);
  while (boundary > 0 && messages[boundary]?.role === "tool") boundary -= 1;
  const older = messages.slice(0, boundary).flatMap((message): ModelMessage[] => {
    if (message.role === "tool") return [];
    if (message.role !== "assistant" || typeof message.content === "string") return [message];
    const kept = message.content.filter((part) => part.type === "text" || part.type === "custom");
    return kept.length > 0 ? [{ ...message, content: kept }] : [];
  });
  return [...older, ...messages.slice(boundary)];
}

function loopSettings(options: HarnessLoopOptions, usage: LoopUsage) {
  const { stopAt } = options;
  const outOfTime: StopCondition<ToolSet> = () => stopAt !== undefined && Date.now() >= stopAt;
  return {
    model: options.model.model,
    instructions: options.model.instructionOptions
      ? { role: "system" as const, content: options.instructions, providerOptions: options.model.instructionOptions }
      : options.instructions,
    messages: options.messages,
    tools: options.tools,
    ...(options.model.reasoning ? { reasoning: options.model.reasoning } : {}),
    ...(options.model.providerOptions ? { providerOptions: options.model.providerOptions } : {}),
    ...(options.signal ? { abortSignal: options.signal } : {}),
    maxRetries: 2,
    stopWhen: [isStepCount(options.maxSteps ?? MAX_TURN_STEPS), outOfTime],
    onLanguageModelCallEnd: (call: { usage: LanguageModelUsage }) => options.model.onUsage?.(call.usage),
    onStepEnd: (step: { usage: LanguageModelUsage }) => addStep(usage, step.usage),
  };
}

function loopEnd(
  options: HarnessLoopOptions,
  ended: { stoppedBy?: string | undefined; finishReason: string; steps: number },
): HarnessLoopEnd {
  if (ended.stoppedBy === "stop-condition") {
    const limit = options.maxSteps ?? MAX_TURN_STEPS;
    return ended.steps >= limit
      ? { status: "failed", error: new Error(`The agent stopped after ${limit} steps without finishing. Send a message to continue.`) }
      : { status: "out-of-time" };
  }
  const cutShort = CUT_SHORT[ended.finishReason];
  return cutShort ? { status: "failed", error: new Error(cutShort) } : { status: "finished" };
}

export function streamHarnessTurn(options: HarnessLoopOptions) {
  const usage = emptyUsage();
  let failure: { error: unknown } | undefined;
  let ended: Parameters<typeof loopEnd>[1] | undefined;
  const result = streamText({
    ...loopSettings(options, usage),
    experimental_transform: smoothStream({ chunking: "word", delayInMs: null }),
    onError: ({ error }) => {
      failure ??= { error };
    },
    onEnd: (event) => {
      ended = { stoppedBy: event.stoppedBy, finishReason: event.finishReason, steps: event.steps.length };
    },
  });
  return {
    stream: result.stream,
    usage,
    end: async (): Promise<HarnessLoopEnd> => {
      await result.consumeStream();
      if (failure) return { status: "failed", error: failure.error };
      if (!ended) return { status: "failed", error: new Error("The model's reply ended without a result.") };
      return loopEnd(options, ended);
    },
  };
}

export interface HelperLoopOptions extends HarnessLoopOptions {
  readonly onChunk?: ((chunk: UIMessageChunk) => void) | undefined;
}

export async function runHelperLoop(options: HelperLoopOptions) {
  const usage = emptyUsage();
  let failure: { error: unknown } | undefined;
  const result = streamText({
    ...loopSettings({ ...options, maxSteps: options.maxSteps ?? MAX_HELPER_STEPS }, usage),
    onError: ({ error }) => {
      failure ??= { error };
    },
  });
  const chunks = toUIMessageStream({ stream: result.stream, tools: options.tools, sendStart: false, sendFinish: false });
  for await (const chunk of chunks) {
    if (chunk.type !== "error" && chunk.type !== "abort") options.onChunk?.(chunk);
  }
  if (failure) throw failure.error;
  const [content, stoppedBy] = await Promise.all([result.content, result.stoppedBy]);
  return {
    text: replyText(content),
    usage,
    complete: stoppedBy !== "stop-condition",
  };
}
