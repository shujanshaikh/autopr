import type { SubAgentStatus } from "@autopr/shared/sub-agent";
import type { UIMessage, UIMessageChunk } from "ai";
import { Clock, Duration, Effect, Exit, Fiber, Schedule, Schema, Semaphore } from "effect";

import { applyForkChanges, describeChanges, forkWorkspace } from "../fork";
import { TrimmedText } from "../internal/schema";
import type { SandboxSession } from "../sandbox/handle";
import { keepSandboxAwake } from "../sandbox/keep-awake";
import { Sandboxes } from "../sandbox/sandboxes";
import { agentTool, type AgentTool, type ToolCallContext } from "../tool";
import { TurnRecorder } from "./record";
import { runHelperLoop, type HarnessModel, type LoopUsage, type ReasoningLevel } from "./loop";
import { harnessSystemPrompt, HELPER_RULES } from "./system-prompt";
import { machineTools } from "./tools";

const MAX_CONCURRENT_SUB_AGENTS = 4;
const MAX_REPLY_CHARS = 40_000;
const READ_HELPER_EFFORT: ReasoningLevel = "low";
const SAVE_EVERY = Duration.seconds(5);
const LIVE_DRAIN = Duration.seconds(10);
const SAVE_TIMEOUT = Duration.seconds(10);

export const SUB_AGENT_TOOL = "sub-agent";

const SubAgentInput = Schema.Struct({
  description: TrimmedText(1, 120, "A short, specific label for the task."),
  prompt: TrimmedText(
    1,
    50_000,
    "A self-contained prompt with the context, the expected result, and for writers a file scope that does not overlap other tasks.",
  ),
  access: Schema.Literals(["read", "write"]).annotate({
    description: "read (default): investigate your workspace without editing it. write: make changes on a copy of your machine at the current HEAD; they are applied to your workspace when the task finishes.",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("read"))),
});

export class SubAgentError extends Schema.TaggedError<SubAgentError>()("SubAgentError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface SubAgentTranscript {
  readonly toolCallId: string;
  readonly description: string;
  readonly status: SubAgentStatus;
  readonly parts: UIMessage["parts"];
}

export interface SubAgentWatch<R = never> {
  readonly stream: (toolCallId: string, chunks: ReadableStream<UIMessageChunk>) => Effect.Effect<void, unknown, R>;
  readonly save: (transcript: SubAgentTranscript) => Effect.Effect<void, unknown, R>;
}

export interface SubAgentOptions<R = never> {
  readonly session: SandboxSession;
  readonly model: HarnessModel;
  readonly stopAt?: number | undefined;
  readonly onUsage?: ((usage: LoopUsage, durationMs: number) => void) | undefined;
  readonly watch?: SubAgentWatch<R> | undefined;
}

type OnChunk = (chunk: UIMessageChunk) => void;

function liveChunks() {
  let controller: ReadableStreamDefaultController<UIMessageChunk> | undefined;
  let open = true;
  const stream = new ReadableStream<UIMessageChunk>({
    start: (opened) => {
      controller = opened;
    },
    cancel: () => {
      open = false;
    },
  });
  const push = (chunk: UIMessageChunk) => {
    if (!open) return;
    try {
      controller?.enqueue(chunk);
    } catch {
      open = false;
    }
  };
  const close = () => {
    if (!open) return;
    open = false;
    try {
      controller?.close();
    } catch {
      return;
    }
  };
  return { stream, push, close };
}

const watched = <A, E, R, W>(
  watch: SubAgentWatch<W> | undefined,
  toolCallId: string | undefined,
  description: string,
  run: (onChunk?: OnChunk) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | W> => {
  if (!watch || !toolCallId) return run();
  return Effect.gen(function* () {
    const recorder = new TurnRecorder();
    const live = liveChunks();
    const save = (status: SubAgentStatus) => Effect.suspend(() =>
      watch.save({ toolCallId, description, status, parts: recorder.parts })).pipe(
      Effect.timeout(SAVE_TIMEOUT),
      Effect.catchCause((cause) => Effect.logWarning("Could not save the sub-agent's transcript", cause)),
    );
    let saved = 0;
    const saveProgress = Effect.suspend(() => {
      if (recorder.version === saved) return Effect.void;
      saved = recorder.version;
      return save("running");
    });
    const streaming = yield* Effect.forkChild(watch.stream(toolCallId, live.stream).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Could not stream the sub-agent's activity", cause)),
    ));
    live.push({ type: "start" });
    yield* save("running");
    const saving = yield* Effect.forkChild(Effect.repeat(Effect.andThen(Effect.sleep(SAVE_EVERY), saveProgress), Schedule.forever));
    const onChunk: OnChunk = (chunk) => {
      recorder.apply(chunk);
      live.push(chunk);
    };
    return yield* run(onChunk).pipe(Effect.onExit((exit) => Effect.gen(function* () {
      yield* Fiber.interrupt(saving);
      yield* save(Exit.isSuccess(exit) ? "completed" : "failed");
      live.push({ type: "finish" });
      live.close();
      yield* Fiber.join(streaming).pipe(Effect.timeout(LIVE_DRAIN), Effect.ignore);
    })));
  });
};

export const runHelper = Effect.fn("runHelper")(function* (
  session: SandboxSession,
  options: Pick<SubAgentOptions, "model" | "stopAt" | "onUsage"> & {
    readonly access: "read" | "write";
    readonly rules: string;
    readonly prompt: string;
    readonly effort?: ReasoningLevel | undefined;
    readonly onChunk?: OnChunk | undefined;
  },
) {
  const started = yield* Clock.currentTimeMillis;
  const model = options.effort && options.model.withEffort ? options.model.withEffort(options.effort) : options.model;
  const tools = machineTools(session, options.access, model);
  const result = yield* Effect.tryPromise({
    try: (signal) => runHelperLoop({
      model,
      instructions: harnessSystemPrompt({ toolNames: Object.keys(tools), rules: options.rules, family: model.family }),
      messages: [{ role: "user", content: `Work in ${session.workDir}.\n\n${options.prompt}` }],
      tools,
      signal,
      stopAt: options.stopAt,
      onChunk: options.onChunk,
    }),
    catch: (cause) => new SubAgentError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
  });
  options.onUsage?.(result.usage, (yield* Clock.currentTimeMillis) - started);
  const reply = result.text || (result.complete ? "The helper finished without a reply." : "The helper ran out of time before it replied.");
  return reply.length > MAX_REPLY_CHARS ? `[Earlier output left out.]\n${reply.slice(-MAX_REPLY_CHARS)}` : reply;
});

export function subAgentTool<R = never>(options: SubAgentOptions<R>): AgentTool<Sandboxes | R> {
  const slots = Semaphore.makeUnsafe(MAX_CONCURRENT_SUB_AGENTS);
  const applying = Semaphore.makeUnsafe(1);
  const task = (input: typeof SubAgentInput.Type) => `Task: ${input.description}\n\n${input.prompt}`;
  const helper = { model: options.model, stopAt: options.stopAt, onUsage: options.onUsage };

  const write = Effect.fnUntraced(function* (input: typeof SubAgentInput.Type, onChunk?: OnChunk) {
    const sandboxes = yield* Sandboxes;
    const fork = yield* Effect.acquireRelease(forkWorkspace(options.session), ({ session }) =>
      sandboxes.delete(session.sandbox.id).pipe(Effect.ignore));
    yield* keepSandboxAwake(fork.session.sandbox);
    const reply = yield* runHelper(fork.session, { ...helper, access: "write", rules: HELPER_RULES.write, prompt: task(input), onChunk });
    const changes = yield* applyForkChanges(options.session, fork.session, fork.head, applying);
    return [describeChanges(changes), reply].filter(Boolean).join("\n\n");
  }, Effect.scoped);

  const read = (input: typeof SubAgentInput.Type, onChunk?: OnChunk) =>
    runHelper(options.session, { ...helper, access: "read", rules: HELPER_RULES.read, prompt: task(input), effort: READ_HELPER_EFFORT, onChunk });

  return agentTool(
    SUB_AGENT_TOOL,
    [
      "Hand one concrete, bounded task to a helper agent and wait for its result. The helper runs on your model, gets only the prompt you write, and cannot delegate again. Each helper adds its own model usage to the turn, so do small lookups yourself.",
      "Use access read (the default) to investigate: the helper shares your machine and workspace, has no file-editing tools, and works at low reasoning effort, so give it searches and fact-finding, not design decisions.",
      "Use access write for changes: the helper works on a copy of your machine at your current HEAD with a clean working tree, so it does not see your uncommitted changes. When it finishes, its changes are applied to your workspace and the result lists the files or the conflict.",
      `Call this several times in one response to run independent tasks together, giving writers separate file scopes; at most ${MAX_CONCURRENT_SUB_AGENTS} run at once.`,
    ].join(" "),
    SubAgentInput,
    (input, context: ToolCallContext) => watched(options.watch, context.toolCallId, input.description, (onChunk) =>
      input.access === "write" ? write(input, onChunk) : read(input, onChunk)).pipe(slots.withPermits(1)),
  );
}
