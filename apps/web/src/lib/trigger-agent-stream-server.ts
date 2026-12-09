import { activeRun, type ThreadRun } from "@autopr/shared/thread-run";
import "@tanstack/react-start/server-only";

import { createUIMessageStreamResponse, type UIMessageChunk } from "ai";
import { Clock, Effect, Option, Ref, Stream } from "effect";

import { ApiError, flatErrorResponse } from "#/lib/api-route-server";
import {
  lookupTriggerAgentRun,
  reconcileThreadWithTriggerRun,
  triggerCall,
  TriggerError,
  type TriggerAgentRun,
  type TriggerAgentRunLookup,
  TriggerRuns,
} from "#/lib/trigger-agent-run-server";
import { agentUIStream, subAgentUIStream } from "#/trigger/streams";

const REALTIME_REQUEST_TIMEOUT_SECONDS = 55;

export function parseStartIndex(value: string | undefined) {
  if (value === undefined) return 0;
  const startIndex = Number.parseInt(value, 10);
  return Number.isSafeInteger(startIndex) && startIndex >= 0 ? startIndex : null;
}
const TRIGGER_RUN_VISIBILITY_GRACE_MS = 30_000;

export function isTriggerRunVisibilityPending(
  thread: { run?: ThreadRun; updatedAt: number },
  runId: string,
  now: number,
) {
  return activeRun(thread)?.runId === runId && now - thread.updatedAt < TRIGGER_RUN_VISIBILITY_GRACE_MS;
}

export const ensureTerminalRunFinishes = <E, R, E2, R2>(
  chunks: Stream.Stream<UIMessageChunk, E, R>,
  runId: string,
  onTerminal: (run: TriggerAgentRun | null) => Effect.Effect<void, E2, R2>,
): Stream.Stream<UIMessageChunk, E | E2 | TriggerError, R | R2 | TriggerRuns> =>
  Stream.unwrap(Effect.map(Ref.make(false), (finished) => {
    const settle = Effect.gen(function* () {
      if (yield* Ref.get(finished)) {
        yield* onTerminal(null);
        return [];
      }
      const run = yield* TriggerRuns.use((runs) => runs.retrieve(runId));
      if (Option.isSome(run) && !run.value.isCompleted) return [];
      yield* onTerminal(Option.getOrNull(run));
      return [{ type: "finish" } satisfies UIMessageChunk];
    });
    return chunks.pipe(
      Stream.takeUntil((chunk) => chunk.type === "finish"),
      Stream.tap((chunk) => chunk.type === "finish" ? Ref.set(finished, true) : Effect.void),
      Stream.concat(Stream.flatMap(Stream.fromEffect(settle), Stream.fromIterable)),
    );
  }));

const finishedUIMessageStream = () => createUIMessageStreamResponse({ stream: Stream.toReadableStream(Stream.make({ type: "finish" })) });
const emptyUIMessageStream = () => createUIMessageStreamResponse({ stream: Stream.toReadableStream(Stream.empty) });

type StreamThread = { projectId: string; threadId: string; run?: ThreadRun; updatedAt: number };

type Reconcile = (threadId: string, runId: string, run: TriggerAgentRun | null) => ReturnType<typeof reconcileThreadWithTriggerRun>;

const readOnly: Reconcile = () => Effect.void;

const unreadableRunResponse = Effect.fnUntraced(function* (
  thread: StreamThread,
  runId: string,
  lookup: TriggerAgentRunLookup,
  reconcile: Reconcile,
) {
  if (
    (lookup.status === "found" && !lookup.run.isCompleted)
    || (lookup.status === "not-found" && isTriggerRunVisibilityPending(thread, runId, yield* Clock.currentTimeMillis))
  ) {
    return emptyUIMessageStream();
  }

  yield* reconcile(thread.threadId, runId, lookup.status === "found" ? lookup.run : null);
  if (lookup.status === "mismatch") {
    return flatErrorResponse(new ApiError({ status: 404, code: "AGENT_RUN_NOT_FOUND", message: "Agent run not found." }));
  }
  return finishedUIMessageStream();
});

export const agentRunStreamResponse = Effect.fn("agentRunStreamResponse")(function* (options: {
  thread: StreamThread;
  runId: string;
  startIndex: number;
  signal: AbortSignal;
  subAgentToolCallId?: string;
}) {
  const { thread, runId } = options;
  const subAgent = options.subAgentToolCallId;
  const reconcile = subAgent === undefined ? reconcileThreadWithTriggerRun : readOnly;
  const lookup = yield* lookupTriggerAgentRun(runId, thread);
  if (lookup.status !== "found") return yield* unreadableRunResponse(thread, runId, lookup, reconcile);

  const stream = subAgent === undefined ? agentUIStream : subAgentUIStream(subAgent);
  const read = yield* triggerCall(() => stream.read(runId, {
    startIndex: options.startIndex,
    timeoutInSeconds: REALTIME_REQUEST_TIMEOUT_SECONDS,
    signal: options.signal,
  })).pipe(Effect.map(Option.some), Effect.catchIf((error) => error.notFound, () => Effect.succeedNone));
  if (Option.isNone(read)) return yield* triggerNotFound(thread, runId, reconcile);

  const chunks = Stream.fromReadableStream({ evaluate: () => read.value, onError: (cause) => TriggerError.fromCause(cause) });
  const settled = ensureTerminalRunFinishes(chunks, runId, (terminalRun) => reconcile(thread.threadId, runId, terminalRun));
  return createUIMessageStreamResponse({ stream: yield* Stream.toReadableStreamEffect(settled) });
});

const triggerNotFound = (thread: StreamThread, runId: string, reconcile: Reconcile) =>
  Effect.flatMap(lookupTriggerAgentRun(runId, thread), (lookup) => unreadableRunResponse(thread, runId, lookup, reconcile));
