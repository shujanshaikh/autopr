import { COMPACTION_PART } from "@autopr/shared/assistant-parts";
import { isToolUIPart, smoothStream, streamText, toUIMessageStream, type LanguageModelUsage, type ToolSet, type UIMessageChunk } from "ai";
import { type Cause, Clock, Duration, Effect, Fiber, Option, Predicate, Queue, Ref, Schema, Stream } from "effect";

import { compact, contextLimit, estimateTokens } from "./compaction";
import { conversationMessages, note, stepMessages, type Conversation, type Entry, type Part } from "./conversation";
import { addModelUsage, emptyUsage, type HarnessModel, type LoopUsage } from "./model";
import { MAX_RETRY_DELAY, modelError, retryModel, RetryUntil, type ModelError } from "./model-error";
import { TurnRecorder } from "./record";
import { StepStream } from "./step-stream";

export interface AgentLoopOptions {
  readonly model: HarnessModel;
  readonly instructions: string;
  readonly conversation: Conversation;
  readonly context?: string | undefined;
  readonly tools: ToolSet;
  readonly partial?: readonly Part[] | undefined;
  readonly stopAt?: number | undefined;
  readonly maxSteps?: number | undefined;
  readonly describeError?: ((error: unknown) => string) | undefined;
}

export interface LoopEnd {
  readonly status: "finished" | "out-of-time";
  readonly reply: string;
}

export class StepLimitReached extends Schema.TaggedError<StepLimitReached>()("StepLimitReached", {
  steps: Schema.Natural,
  reply: Schema.String,
}) {
  override get message() {
    return `The agent stopped after ${this.steps} steps without finishing. Send a message to continue.`;
  }
}

export class ReplyStopped extends Schema.TaggedError<ReplyStopped>()("ReplyStopped", {
  message: Schema.String,
}) {}

export class ConversationTooLong extends Schema.TaggedError<ConversationTooLong>()("ConversationTooLong", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "The conversation no longer fits the model's context window and could not be shortened. Start a new thread, or pick a model with a larger context window.";
  }
}

export type LoopError = ModelError | StepLimitReached | ReplyStopped | ConversationTooLong;

const MAX_STEPS = 400;
const MAX_CUT_OFF_REPLIES = 3;
const COMPACTION_RETRY_TOKENS = 20_000;
const LONGEST_SILENCE = Duration.minutes(10);

const cutOffCall = (toolName: string) =>
  `${toolName} was not run: the reply reached its output limit, so the arguments may be incomplete. Send the call again with complete arguments, and split very large content over several calls.`;
const droppedCall = (toolName: string) =>
  `${toolName} was not run: the connection to the model was lost before the reply finished. Send the call again if it is still needed.`;
const CUT_OFF_NOTE =
  "[Autopr] Your last reply reached the output limit and was cut off. Continue from where it stopped, without repeating it, in smaller steps.";
const DROPPED_NOTE =
  "[Autopr] The connection to the model was lost during your last reply. Continue from where it stopped, without repeating it.";

function closingReply(parts: readonly Part[]) {
  const spoken = parts.slice(parts.findLastIndex((part) => isToolUIPart(part)) + 1);
  return spoken.flatMap((part) => part.type === "text" ? [part.text] : []).join("").trim();
}

interface LoopState {
  readonly conversation: Conversation;
  readonly measuredTokens: number;
  readonly compactAbove: number;
}

interface Loop {
  readonly options: AgentLoopOptions;
  readonly state: Ref.Ref<LoopState>;
  readonly usage: Ref.Ref<LoopUsage>;
  readonly recorder: TurnRecorder;
  readonly emit: (chunks: readonly UIMessageChunk[]) => Effect.Effect<void>;
}

const remember = (loop: Loop, entries: readonly Entry[], measuredTokens?: number) =>
  Ref.update(loop.state, (state): LoopState => ({
    ...state,
    conversation: { ...state.conversation, entries: [...state.conversation.entries, ...entries] },
    ...(measuredTokens === undefined ? {} : { measuredTokens }),
  }));

const meter = (loop: Loop, usage: LanguageModelUsage) =>
  Ref.update(loop.usage, (total) => addModelUsage(total, usage)).pipe(
    Effect.andThen(loop.options.model.onUsage?.(usage) ?? Effect.void),
  );

const replyTokens = (usage: LanguageModelUsage) => (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);

const meterReply = (loop: Loop, usage: LanguageModelUsage) =>
  Ref.update(loop.usage, (total) => ({ ...total, modelCalls: total.modelCalls + 1, contextTokens: replyTokens(usage) })).pipe(
    Effect.andThen(meter(loop, usage)),
  );

const keepPartialReply = Effect.fnUntraced(function* (loop: Loop, from: number, text: string) {
  const messages = stepMessages(loop.recorder.parts.slice(from), loop.options.model.replayReasoning);
  if (messages.length > 0) yield* remember(loop, [{ kind: "step", messages }, note(text)]);
  return messages.length > 0;
});

function wordChunk(buffer: string) {
  const prefix = /^.{128}/su.exec(buffer)?.[0];
  const word = /^\s*\S+\s+/.exec(prefix ?? buffer)?.[0];
  if (word) return word;
  if (prefix === buffer && !prefix.isWellFormed()) return;
  return prefix;
}

const requestReply = Effect.fnUntraced(function* (loop: Loop) {
  const { model, instructions, tools, describeError } = loop.options;
  const { conversation } = yield* Ref.get(loop.state);
  const abortSignal = yield* Effect.abortSignal;
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  const from = loop.recorder.parts.length;
  const step = new StepStream();
  let failure: { error: unknown } | undefined;
  const unanswered = new AbortController();
  const waiting = yield* Effect.sleep(LONGEST_SILENCE).pipe(
    Effect.andThen(Effect.sync(() => unanswered.abort())),
    Effect.forkScoped,
  );

  const result = streamText({
    model: model.model,
    instructions: model.instructionOptions
      ? { role: "system", content: instructions, providerOptions: model.instructionOptions }
      : instructions,
    messages: conversationMessages(conversation),
    tools,
    maxRetries: 0,
    timeout: { firstChunkMs: Duration.toMillis(LONGEST_SILENCE), chunkMs: Duration.toMillis(LONGEST_SILENCE) },
    abortSignal: AbortSignal.any([abortSignal, unanswered.signal]),
    experimental_transform: smoothStream({ chunking: wordChunk, delayInMs: null }),
    ...(model.reasoning ? { reasoning: model.reasoning } : {}),
    ...(model.providerOptions ? { providerOptions: model.providerOptions } : {}),
    onLanguageModelCallEnd: ({ usage }) => runSync(meterReply(loop, usage)),
    onError: ({ error }) => {
      failure ??= { error };
    },
  });
  const chunks = () => toUIMessageStream({
    stream: result.stream,
    tools,
    sendStart: false,
    sendFinish: false,
    ...(describeError ? { onError: describeError } : {}),
  });
  yield* Stream.fromReadableStream({ evaluate: chunks, onError: (error) => error }).pipe(
    Stream.runForEach((chunk) => {
      if (chunk.type === "abort") failure ??= { error: new Error("The model sent nothing for too long, so the request timed out.") };
      return Effect.andThen(Fiber.interrupt(waiting), loop.emit(step.write(chunk)));
    }),
    Effect.catch((error) => Effect.sync(() => {
      failure ??= { error };
    })),
  );

  const reply = failure ? undefined : yield* Effect.tryPromise({
    try: async () => ({
      finishReason: await result.finishReason,
      messages: (await result.response).messages,
      text: (await result.text).trim(),
      tokens: replyTokens(await result.usage),
    }),
    catch: (cause) => modelError(cause),
  });
  if (!reply || reply.finishReason === "error" || reply.finishReason === "interrupted") {
    yield* loop.emit(step.close(droppedCall));
    yield* keepPartialReply(loop, from, DROPPED_NOTE);
    return yield* modelError(failure?.error ?? new Error("The model's reply ended without a result."), yield* Clock.currentTimeMillis);
  }
  const { finishReason, messages, text, tokens } = reply;
  if (finishReason === "length") {
    yield* loop.emit(step.close(cutOffCall));
    if (!(yield* keepPartialReply(loop, from, CUT_OFF_NOTE))) yield* remember(loop, [note(CUT_OFF_NOTE)]);
    yield* remember(loop, [], tokens);
    return { finishReason, text, calledTools: false };
  }
  yield* loop.emit(step.close(droppedCall));
  const results = messages.filter((message) => message.role === "tool");
  yield* remember(loop, messages.length > 0 ? [{ kind: "step", messages }] : [], tokens > 0 ? tokens + estimateTokens(results) : 0);
  return { finishReason, text, calledTools: results.length > 0 };
}, Effect.scoped);

const compactNow = Effect.fnUntraced(function* (loop: Loop) {
  const { model, context } = loop.options;
  const { conversation } = yield* Ref.get(loop.state);
  const compacted = yield* compact(conversation, { model, context, meter: (usage) => meter(loop, usage) });
  if (Option.isNone(compacted)) return false;
  yield* Ref.set(loop.state, { conversation: compacted.value, measuredTokens: 0, compactAbove: contextLimit(model) });
  yield* loop.emit([{ type: COMPACTION_PART, data: compacted.value.compaction }]);
  return true;
});

const compactOrLog = (loop: Loop) =>
  compactNow(loop).pipe(
    Effect.catch((error) => Effect.as(Effect.logWarning("Could not summarize the conversation", error), false)),
  );

function contextTokens({ options }: Loop, { conversation, measuredTokens }: LoopState) {
  if (measuredTokens > 0) return measuredTokens;
  const toolText = Object.entries(options.tools).map(([name, { description }]) => `${name}${Predicate.isString(description) ? description : ""}`).join("\n");
  return estimateTokens([{ role: "user", content: `${options.instructions}${toolText}` }, ...conversationMessages(conversation)]);
}

const compactWhenLarge = Effect.fnUntraced(function* (loop: Loop) {
  const state = yield* Ref.get(loop.state);
  const tokens = contextTokens(loop, state);
  if (tokens <= state.compactAbove || (yield* compactOrLog(loop))) return;
  yield* Ref.update(loop.state, (current) => ({ ...current, compactAbove: tokens + COMPACTION_RETRY_TOKENS }));
});

const askModel = (loop: Loop) =>
  retryModel(requestReply(loop)).pipe(
    Effect.catchReason("ModelError", "ContextOverflow", (cause) => Effect.gen(function* () {
      if (!(yield* compactNow(loop))) return yield* new ConversationTooLong({ cause });
      return yield* retryModel(requestReply(loop));
    })),
    Effect.catchReason("ModelError", "ContextOverflow", (cause) => Effect.fail(new ConversationTooLong({ cause }))),
  );

const runLoop = Effect.fn("runAgentLoop")(function* (loop: Loop): Effect.fn.Return<LoopEnd, LoopError> {
  const { stopAt, maxSteps = MAX_STEPS } = loop.options;
  let cutOffReplies = 0;
  let reply = "";
  const timeIsUpWithin = (margin: Duration.Duration) =>
    Effect.map(Clock.currentTimeMillis, (now) => stopAt !== undefined && now + Duration.toMillis(margin) >= stopAt);
  for (let step = 0; step < maxSteps; step += 1) {
    yield* compactWhenLarge(loop);
    if (step > 0 && (yield* timeIsUpWithin(Duration.zero))) return { status: "out-of-time", reply };
    const answer = yield* askModel(loop).pipe(
      Effect.map(Option.some),
      Effect.catchReason("ModelError", "ModelUnavailable", (_, error) => Effect.gen(function* () {
        if (step > 0 && (yield* timeIsUpWithin(MAX_RETRY_DELAY))) return Option.none();
        return yield* error;
      })),
    );
    if (Option.isNone(answer)) return { status: "out-of-time", reply };
    const { finishReason, text, calledTools } = answer.value;
    reply = closingReply(loop.recorder.parts) || text;
    if (finishReason === "content-filter") return yield* new ReplyStopped({ message: "The provider's content filter stopped the model's reply." });
    cutOffReplies = finishReason === "length" ? cutOffReplies + 1 : 0;
    if (cutOffReplies > MAX_CUT_OFF_REPLIES) {
      return yield* new ReplyStopped({ message: "The model's replies kept reaching its output limit before they finished. Send a message to continue." });
    }
    if (cutOffReplies === 0 && !calledTools) return { status: "finished", reply };
  }
  return yield* new StepLimitReached({ steps: maxSteps, reply });
});

export const startAgentLoop = Effect.fnUntraced(function* (options: AgentLoopOptions) {
  const recorder = new TurnRecorder(options.partial);
  const queue = yield* Queue.unbounded<UIMessageChunk, Cause.Done>();
  const usage = yield* Ref.make(emptyUsage);
  const state = yield* Ref.make<LoopState>({
    conversation: options.conversation,
    measuredTokens: 0,
    compactAbove: contextLimit(options.model),
  });
  const emit = (chunks: readonly UIMessageChunk[]) => Effect.suspend(() => {
    for (const chunk of chunks) recorder.apply(chunk);
    return Effect.asVoid(Queue.offerAll(queue, chunks));
  });
  const running = yield* runLoop({ options, state, usage, recorder, emit }).pipe(
    Effect.provideService(RetryUntil, options.stopAt),
    Effect.ensuring(Queue.end(queue)),
    Effect.forkScoped,
  );
  return {
    stream: Stream.fromQueue(queue),
    recorder,
    usage: Ref.get(usage),
    end: Fiber.join(running),
    stop: Fiber.interrupt(running),
  };
});

export type AgentTurn = Effect.Success<ReturnType<typeof startAgentLoop>>;
