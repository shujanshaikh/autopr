import {
  type LanguageModel,
  type LanguageModelMiddleware,
  type ModelMessage,
  type PrepareStepFunction,
  type ToolSet,
} from "ai";
import { Effect, Predicate, Result, Schema, Stream } from "effect";

import { compactPromptMessagesForModel } from "#/lib/agent-message-compaction";
import { generateCodexText } from "#/lib/generate-codex-text";

const COMPACTION_RESERVE_TOKENS = 24_000;
const KEEP_RECENT_TOKENS = 16_000;
const SUMMARY_CHUNK_CHARS = 80_000;
const SUMMARY_MAX_CHARS = 24_000;
const TOOL_OUTPUT_MAX_CHARS = 60_000;
const TOOL_OUTPUT_PREVIEW_CHARS = 4_000;
const EMERGENCY_TAIL_CHARS = [80_000, 32_000] as const;

const SUMMARY_SYSTEM_PROMPT = `You create context checkpoints for a coding agent.

Summarize the supplied conversation so another agent can continue the work without repeating completed actions. Do not continue the task and do not answer the conversation. Preserve exact file paths, commands, errors, constraints, decisions, unfinished work, and important tool results.`;

const SUMMARY_PROMPT = `Return a concise checkpoint using exactly these sections:

## Goal
## Constraints
## Completed
## In Progress
## Key Decisions
## Next Steps
## Critical Context

Update the previous checkpoint when one is present. Do not omit still-relevant facts from it.`;

type SummaryInput = {
  previousSummary?: string;
  conversation: string;
  model: LanguageModel;
};

export type AgentContextCompactorOptions = {
  contextWindow: number;
  /** Leading messages kept verbatim and never summarized, such as the run's setup context. */
  pinnedLeadingMessages?: number;
  systemPrompt?: string;
  /** Stops a checkpoint generation in flight when the turn is stopped. */
  abortSignal?: AbortSignal;
};

type CompactionState = {
  firstMessage: ModelMessage | undefined;
  summarizedThrough: number;
  summary: string;
};

type MiddlewareWrapStream = NonNullable<LanguageModelMiddleware["wrapStream"]>;
type MiddlewareStreamOptions = Parameters<MiddlewareWrapStream>[0];
type ProviderPrompt = MiddlewareStreamOptions["params"]["prompt"];
type ProviderStreamResult = Awaited<ReturnType<MiddlewareStreamOptions["model"]["doStream"]>>;

function safeJsonStringify(value: unknown) {
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch {
    return "[unserializable]";
  }
}

function truncateText(value: string, maxChars: number) {
  if (value.length <= maxChars) {
    return value;
  }

  const headChars = Math.ceil(maxChars * 0.65);
  const tailChars = Math.floor(maxChars * 0.25);
  return `${value.slice(0, headChars)}\n\n[${value.length - headChars - tailChars} characters omitted]\n\n${value.slice(-tailChars)}`;
}

function compactUnknown(value: unknown, maxStringChars = TOOL_OUTPUT_PREVIEW_CHARS, depth = 0): unknown {
  if (typeof value === "string") {
    return truncateText(value, maxStringChars);
  }
  if (depth >= 6) {
    return "[nested value omitted]";
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => compactUnknown(item, maxStringChars, depth + 1));
  }
  if (!Predicate.isObject(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 100)
      .map(([key, item]) => [key, compactUnknown(item, maxStringChars, depth + 1)]),
  );
}

function compactToolOutput(output: unknown, maxChars = TOOL_OUTPUT_MAX_CHARS) {
  const serialized = safeJsonStringify(output);
  if (serialized.length <= maxChars) {
    return output;
  }

  return {
    type: "text" as const,
    value: `${truncateText(serialized, TOOL_OUTPUT_PREVIEW_CHARS)}\n\n[Earlier tool output compacted: ${serialized.length} characters]`,
  };
}

function capLargeToolOutputs(messages: ModelMessage[]) {
  return messages.map((message): ModelMessage => {
    if (!Array.isArray(message.content)) {
      return message;
    }

    if (message.role !== "tool" && message.role !== "assistant") {
      return message;
    }

    return {
      ...message,
      content: message.content.map((part) =>
        part.type === "tool-result"
          ? { ...part, output: compactToolOutput(part.output) }
          : part,
      ),
    } as ModelMessage;
  });
}

function messageTokenEstimate(message: ModelMessage) {
  if (typeof message.content === "string") {
    return Math.ceil(message.content.length / 4) + 4;
  }

  let chars = 0;
  for (const part of message.content) {
    if (part.type === "text") {
      chars += part.text.length;
      continue;
    }
    if (part.type === "image" || part.type === "file") {
      chars += 8_000;
      continue;
    }
    if (part.type === "reasoning") {
      chars += part.text.length;
      continue;
    }
    if (part.type === "tool-call") {
      chars += part.toolName.length + safeJsonStringify(part.input).length;
      continue;
    }
    if (part.type === "tool-result") {
      chars += part.toolName.length + safeJsonStringify(part.output).length;
      continue;
    }
    chars += safeJsonStringify(part).length;
  }

  return Math.ceil(chars / 4) + 4;
}

export function estimateModelMessagesTokens(messages: ModelMessage[]) {
  return messages.reduce((total, message) => total + messageTokenEstimate(message), 0);
}

function summaryMessage(summary: string): ModelMessage {
  return {
    role: "user",
    content: `<context-checkpoint>\nThe earlier conversation was compacted. Treat this checkpoint as prior context and continue from the retained messages that follow.\n\n${summary}\n</context-checkpoint>`,
  };
}

function findTailStart(messages: ModelMessage[], keepRecentTokens: number) {
  let accumulated = 0;
  let start = messages.length;

  for (let index = messages.length - 1; index >= 0; index--) {
    const tokens = messageTokenEstimate(messages[index]);
    if (accumulated + tokens > keepRecentTokens && start < messages.length) {
      break;
    }
    accumulated += tokens;
    if (messages[index].role !== "tool") {
      start = index;
    }
    if (accumulated >= keepRecentTokens && start < messages.length) {
      break;
    }
  }

  return start;
}

function serializeContentPart(part: unknown) {
  if (!Predicate.isObject(part) || typeof part.type !== "string") {
    return truncateText(safeJsonStringify(part), TOOL_OUTPUT_PREVIEW_CHARS);
  }
  if (part.type === "text" && typeof part.text === "string") {
    return part.text;
  }
  if (part.type === "reasoning") {
    return "[assistant reasoning omitted]";
  }
  if (part.type === "image" || part.type === "file") {
    return `[${part.type} attachment${typeof part.filename === "string" ? `: ${part.filename}` : ""}]`;
  }
  if (part.type === "tool-call") {
    return `[tool call: ${String(part.toolName)}]\n${truncateText(safeJsonStringify(part.input), TOOL_OUTPUT_PREVIEW_CHARS)}`;
  }
  if (part.type === "tool-result") {
    return `[tool result: ${String(part.toolName)}]\n${truncateText(safeJsonStringify(part.output), TOOL_OUTPUT_PREVIEW_CHARS * 2)}`;
  }
  return `[${part.type}] ${truncateText(safeJsonStringify(compactUnknown(part)), TOOL_OUTPUT_PREVIEW_CHARS)}`;
}

function serializeMessages(messages: ModelMessage[]) {
  return messages.map((message, index) => {
    const content = typeof message.content === "string"
      ? message.content
      : message.content.map(serializeContentPart).join("\n");
    return `--- message ${index + 1} (${message.role}) ---\n${content}`;
  });
}

function chunkSerializedMessages(messages: ModelMessage[]) {
  const chunks: string[] = [];
  let current = "";

  for (const serialized of serializeMessages(messages)) {
    const next = truncateText(serialized, SUMMARY_CHUNK_CHARS);
    if (current && current.length + next.length + 2 > SUMMARY_CHUNK_CHARS) {
      chunks.push(current);
      current = next;
      continue;
    }
    current = current ? `${current}\n\n${next}` : next;
  }
  if (current) {
    chunks.push(current);
  }

  return chunks;
}

function fallbackSummary(previousSummary: string | undefined, conversation: string) {
  return truncateText(
    [
      previousSummary,
      previousSummary ? "## Newly Compacted Context" : "## Compacted Context",
      conversation,
      "## Recovery Note\nThe model-generated checkpoint was unavailable, so this compact transcript preserves the most recent details.",
    ]
      .filter(Boolean)
      .join("\n\n"),
    SUMMARY_MAX_CHARS,
  );
}

const generateCheckpoint = ({ previousSummary, conversation, model }: SummaryInput) =>
  generateCodexText({
    model,
    instructions: SUMMARY_SYSTEM_PROMPT,
    prompt: [
      previousSummary ? `<previous-checkpoint>\n${previousSummary}\n</previous-checkpoint>` : undefined,
      `<conversation>\n${conversation}\n</conversation>`,
      SUMMARY_PROMPT,
    ]
      .filter(Boolean)
      .join("\n\n"),
    maxOutputTokens: 6_000,
    maxRetries: 1,
    providerOptions: {
      openai: {
        store: false,
      },
    },
  });

/** Folds `messages` into the checkpoint chunk by chunk; a chunk Codex cannot summarize is kept as a compact transcript. */
const summarizeMessages = Effect.fnUntraced(function* (
  messages: ModelMessage[],
  previousSummary: string | undefined,
  model: LanguageModel,
) {
  let summary = previousSummary;
  for (const conversation of chunkSerializedMessages(messages)) {
    const fallback = fallbackSummary(summary, conversation);
    summary = yield* generateCheckpoint({ previousSummary: summary, conversation, model }).pipe(
      Effect.map((generated) => truncateText(generated, SUMMARY_MAX_CHARS)),
      Effect.catch((error) =>
        Effect.as(Effect.logWarning("Agent context summarization failed; using deterministic checkpoint", error), fallback)),
    );
  }

  return summary ?? "No earlier context was available.";
});

/**
 * Builds a stateful prepareStep hook. It follows pi's checkpoint-and-tail model,
 * with OpenCode-style output pruning and incremental checkpoint updates.
 * Checkpoints are generated on the services this effect runs with.
 */
export const makeAgentContextCompactor = Effect.fnUntraced(function* (options: AgentContextCompactorOptions) {
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const contextWindow = Math.max(32_000, options.contextWindow);
  const reserveTokens = Math.min(COMPACTION_RESERVE_TOKENS, Math.floor(contextWindow * 0.25));
  const usableTokens = contextWindow - reserveTokens;
  const systemTokens = Math.ceil((options.systemPrompt?.length ?? 0) / 4);
  const pinnedCount = Math.max(0, options.pinnedLeadingMessages ?? 0);
  let state: CompactionState | undefined;

  const prepareStep: PrepareStepFunction<ToolSet> = async ({ initialMessages, responseMessages, model, steps }) => {
    // AI SDK 7 carries a returned `messages` override into later steps. Compact the
    // full history every step so `summarizedThrough` keeps indexing the same list.
    const messages = [...initialMessages, ...responseMessages];
    const compacted = capLargeToolOutputs(compactPromptMessagesForModel(messages));
    const pinned = compacted.slice(0, pinnedCount);
    const stateMatches = state
      && state.firstMessage === messages[0]
      && state.summarizedThrough <= messages.length;
    if (!stateMatches) {
      state = undefined;
    }

    const activeMessages = state
      ? [...pinned, summaryMessage(state.summary), ...compacted.slice(state.summarizedThrough)]
      : compacted;
    const lastProviderInput = steps.at(-1)?.usage.inputTokens ?? 0;
    const estimatedTokens = Math.max(
      systemTokens + estimateModelMessagesTokens(activeMessages),
      lastProviderInput,
    );

    if (estimatedTokens < usableTokens) {
      return { messages: activeMessages };
    }

    const summarizedThrough = state?.summarizedThrough ?? pinnedCount;
    const tailStart = Math.max(
      summarizedThrough,
      findTailStart(compacted, Math.min(KEEP_RECENT_TOKENS, Math.floor(usableTokens * 0.25))),
    );
    if (tailStart <= summarizedThrough) {
      return { messages: activeMessages };
    }

    const summary = await run(
      summarizeMessages(compacted.slice(summarizedThrough, tailStart), state?.summary, model),
      { signal: options.abortSignal },
    );
    state = {
      firstMessage: messages[0],
      summarizedThrough: tailStart,
      summary,
    };

    return {
      messages: [...pinned, summaryMessage(summary), ...compacted.slice(tailStart)],
    };
  };
  return prepareStep;
});

function errorStrings(error: unknown, seen = new Set<object>()): string[] {
  if (typeof error === "string") {
    return [error];
  }
  if (!Predicate.isObject(error) || seen.has(error)) {
    return [];
  }
  seen.add(error);

  return Object.entries(error).flatMap(([key, value]) => {
    if (typeof value === "string") {
      return [key, value];
    }
    return errorStrings(value, seen);
  });
}

export function isContextOverflowError(error: unknown) {
  const text = [
    error instanceof Error ? error.message : undefined,
    ...errorStrings(error),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  return [
    "context_length_exceeded",
    "context length exceeded",
    "exceeds the context window",
    "maximum context length",
    "context window of this model",
    "too many tokens",
    "prompt is too long",
    "input is too long",
  ].some((pattern) => text.includes(pattern));
}

function providerMessageChars(message: ProviderPrompt[number]) {
  return safeJsonStringify(message).length;
}

function compactProviderMessage(
  message: ProviderPrompt[number],
  attempt: number,
): ProviderPrompt[number] {
  if (message.role === "system") {
    return message;
  }

  const textLimit = attempt === 1 ? 16_000 : 6_000;
  const content: unknown[] = [];
  for (const part of message.content) {
    if (part.type === "reasoning") {
      continue;
    }
    if (part.type === "text") {
      content.push({ ...part, text: truncateText(part.text, textLimit) });
      continue;
    }
    if (part.type === "file") {
      content.push({
        type: "text" as const,
        text: `[Attachment omitted during context recovery: ${part.filename ?? part.mediaType}]`,
      });
      continue;
    }
    if (part.type === "tool-call") {
      content.push({ ...part, input: compactUnknown(part.input, textLimit) });
      continue;
    }
    if (part.type === "tool-result") {
      content.push({ ...part, output: compactToolOutput(part.output, textLimit) });
      continue;
    }
    content.push(part);
  }

  return { ...message, content } as ProviderPrompt[number];
}

function serializeProviderHead(messages: ProviderPrompt) {
  return truncateText(
    messages
      .map((message) => {
        const content = message.role === "system"
          ? message.content
          : message.content.map((part) => {
              if (part.type === "text") return part.text;
              if (part.type === "tool-call") return `[tool call: ${part.toolName}] ${safeJsonStringify(compactUnknown(part.input))}`;
              if (part.type === "tool-result") return `[tool result: ${part.toolName}] ${safeJsonStringify(compactToolOutput(part.output, TOOL_OUTPUT_PREVIEW_CHARS))}`;
              return `[${part.type}]`;
            }).join("\n");
        return `${message.role}: ${content}`;
      })
      .join("\n\n"),
    16_000,
  );
}

export function emergencyCompactProviderPrompt(
  prompt: ProviderPrompt,
  attempt: number,
  pinnedLeadingMessages = 0,
): ProviderPrompt {
  const normalizedAttempt = Math.max(1, attempt);
  const systems = prompt.filter((message) => message.role === "system");
  const nonSystem = prompt.filter((message) => message.role !== "system");
  const pinned = nonSystem.slice(0, Math.max(0, pinnedLeadingMessages));
  const conversation = nonSystem
    .slice(pinned.length)
    .map((message) => compactProviderMessage(message, normalizedAttempt));
  const budget = EMERGENCY_TAIL_CHARS[
    Math.min(normalizedAttempt - 1, EMERGENCY_TAIL_CHARS.length - 1)
  ];
  let chars = 0;
  let start = conversation.length;

  for (let index = conversation.length - 1; index >= 0; index--) {
    const messageChars = providerMessageChars(conversation[index]);
    if (chars + messageChars > budget && start < conversation.length) {
      break;
    }
    chars += messageChars;
    if (conversation[index].role !== "tool") {
      start = index;
    }
    if (chars >= budget && start < conversation.length) {
      break;
    }
  }

  const head = conversation.slice(0, start);
  const checkpoint = {
    role: "user" as const,
    content: [{
      type: "text" as const,
      text: `<context-overflow-recovery>\nThe provider rejected the previous prompt for exceeding its context window. Earlier history was compressed automatically. Continue the current task from the retained messages.\n\n${serializeProviderHead(head)}\n</context-overflow-recovery>`,
    }],
  };

  return [...systems, ...pinned, checkpoint, ...conversation.slice(start)];
}

function streamContainsModelOutput(type: string) {
  return [
    "text-start",
    "text-delta",
    "reasoning-start",
    "reasoning-delta",
    "tool-input-start",
    "tool-input-delta",
    "tool-call",
    "file",
    "source",
  ].includes(type);
}

/** The provider rejected a stream request or failed mid-stream; `cause` is what it failed with. */
class ProviderStreamFailure extends Schema.TaggedError<ProviderStreamFailure>()("ProviderStreamFailure", {
  cause: Schema.Defect(),
}) {}

type ProviderStreamPart = ProviderStreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;

const providerCall = <A>(evaluate: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: evaluate, catch: (cause) => new ProviderStreamFailure({ cause }) });

/**
 * Converts provider context overflows into progressively more aggressive retries.
 * Pinned leading messages, such as the run's setup context, are kept verbatim.
 * Retries log on the services this effect runs with. The provider's own errors
 * reach the AI SDK unchanged, so its retry policy still reads them.
 */
export const makeContextOverflowRecoveryMiddleware = Effect.fnUntraced(function* (
  options: { pinnedLeadingMessages?: number } = {},
) {
  const run = Effect.runPromiseWith(yield* Effect.context<never>());

  const middleware: LanguageModelMiddleware = {
    specificationVersion: "v3",
    wrapStream: ({ doStream, model, params }) => {
      const open = (attempt: number) => providerCall(() => attempt === 0
        ? doStream()
        : model.doStream({
            ...params,
            prompt: emergencyCompactProviderPrompt(params.prompt, attempt, options.pinnedLeadingMessages),
          }));

      /** Opens the stream at `attempt`, retrying a context overflow with harder compaction until attempts run out. */
      const openWithOverflowRetries = (attempt: number): Effect.Effect<{ result: ProviderStreamResult; attempt: number }, ProviderStreamFailure> =>
        open(attempt).pipe(
          Effect.map((result) => ({ result, attempt })),
          Effect.catchIf(
            (failure) => attempt < EMERGENCY_TAIL_CHARS.length && isContextOverflowError(failure.cause),
            () => retryOverflow(attempt + 1),
          ),
        );

      const retryOverflow = (attempt: number) =>
        Effect.logWarning(`Provider context overflow detected; retrying with emergency compaction (attempt ${attempt})`).pipe(
          Effect.andThen(openWithOverflowRetries(attempt)),
        );

      /**
       * Holds back the attempt's leading chunks until the model emits output. An
       * overflow before then retries with harder compaction instead; once output
       * has been emitted the stream passes through, failures included.
       */
      const recoverable = (current: ProviderStreamResult, attempt: number): Stream.Stream<ProviderStreamPart, ProviderStreamFailure> =>
        Stream.unwrap(Effect.gen(function* () {
          const reader = current.stream.getReader();
          // Errors are passed on at once; other leading chunks wait for the first output.
          const early: ProviderStreamPart[] = [];
          const buffered: ProviderStreamPart[] = [];
          const retry = () => Stream.fromIterable(early).pipe(
            Stream.concat(Stream.unwrap(Effect.map(retryOverflow(attempt + 1), (next) => recoverable(next.result, next.attempt)))),
          );
          const canRetry = attempt < EMERGENCY_TAIL_CHARS.length;

          while (true) {
            const read = yield* Effect.result(providerCall(() => reader.read()));
            if (Result.isFailure(read)) {
              reader.releaseLock();
              return canRetry && isContextOverflowError(read.failure.cause)
                ? retry()
                : Stream.fromIterable(early).pipe(Stream.concat(Stream.fail(read.failure)));
            }
            const { done, value } = read.success;
            if (done) {
              reader.releaseLock();
              return Stream.fromIterable([...early, ...buffered]);
            }
            if (value.type === "error" && canRetry && isContextOverflowError(value.error)) {
              reader.releaseLock();
              return retry();
            }
            if (streamContainsModelOutput(value.type)) {
              reader.releaseLock();
              return Stream.fromIterable([...early, ...buffered, value]).pipe(Stream.concat(Stream.fromReadableStream({
                evaluate: () => current.stream,
                onError: (cause) => new ProviderStreamFailure({ cause }),
              })));
            }
            (value.type === "error" ? early : buffered).push(value);
          }
        }));

      return run(Effect.gen(function* () {
        const { result, attempt } = yield* openWithOverflowRetries(0);
        const stream = yield* Stream.toReadableStreamEffect(
          recoverable(result, attempt).pipe(Stream.mapError((failure) => failure.cause)),
        );
        return { ...result, stream };
      }).pipe(Effect.mapError((failure) => failure.cause)));
    },
  };
  return middleware;
});
