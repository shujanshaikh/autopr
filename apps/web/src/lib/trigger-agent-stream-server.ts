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
import { agentUIStream } from "#/trigger/streams";

const REALTIME_REQUEST_TIMEOUT_SECONDS = 55;
const TRIGGER_RUN_VISIBILITY_GRACE_MS = 30_000;

/** Whether `runId` started so recently that Trigger.dev may not serve its reads yet. */
export function isTriggerRunVisibilityPending(
  thread: { currentRunId?: string; updatedAt: number },
  runId: string,
  now: number,
) {
  return thread.currentRunId === runId && now - thread.updatedAt < TRIGGER_RUN_VISIBILITY_GRACE_MS;
}

/**
 * Ends a run's chunk stream at its first `finish`, then settles the run with
 * `onTerminal(null)`. The finish reaches the client first: settlement can take
 * seconds during an outage but must not keep the client streaming, and the
 * upstream read, which Trigger.dev can hold open until its timeout, is closed
 * right away. A stream that ends without `finish` settles and finishes only
 * when the run is gone or completed; an active run keeps the client attached.
 */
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

type StreamThread = { projectId: string; threadId: string; currentRunId?: string; updatedAt: number };

/** A run Trigger.dev cannot stream: still starting or running keeps the client attached; gone settles the thread. */
const unreadableRunResponse = Effect.fnUntraced(function* (thread: StreamThread, runId: string, lookup: TriggerAgentRunLookup) {
  if (
    (lookup.status === "found" && !lookup.run.isCompleted)
    || (lookup.status === "not-found" && isTriggerRunVisibilityPending(thread, runId, yield* Clock.currentTimeMillis))
  ) {
    return emptyUIMessageStream();
  }

  yield* reconcileThreadWithTriggerRun(thread.threadId, runId, lookup.status === "found" ? lookup.run : null);
  if (lookup.status === "mismatch") {
    return flatErrorResponse(new ApiError({ status: 404, code: "AGENT_RUN_NOT_FOUND", message: "Agent run not found." }));
  }
  return finishedUIMessageStream();
});

/**
 * Streams a thread run's UI message chunks from `startIndex`, so a client can
 * reconnect mid-run. A run Trigger.dev cannot read yet keeps the client attached
 * with an empty stream; a run that is gone settles the thread and finishes.
 */
export const agentRunStreamResponse = Effect.fn("agentRunStreamResponse")(function* (options: {
  thread: StreamThread;
  runId: string;
  startIndex: number;
  signal: AbortSignal;
}) {
  const { thread, runId } = options;
  const lookup = yield* lookupTriggerAgentRun(runId, thread);
  if (lookup.status !== "found") return yield* unreadableRunResponse(thread, runId, lookup);

  const read = yield* triggerCall(() => agentUIStream.read(runId, {
    startIndex: options.startIndex,
    timeoutInSeconds: REALTIME_REQUEST_TIMEOUT_SECONDS,
    signal: options.signal,
  })).pipe(Effect.map(Option.some), Effect.catchIf((error) => error.notFound, () => Effect.succeedNone));
  if (Option.isNone(read)) return yield* triggerNotFound(thread, runId);

  const chunks = Stream.fromReadableStream({ evaluate: () => read.value, onError: (cause) => TriggerError.fromCause(cause) });
  const settled = ensureTerminalRunFinishes(chunks, runId, (terminalRun) =>
    reconcileThreadWithTriggerRun(thread.threadId, runId, terminalRun));
  return createUIMessageStreamResponse({ stream: yield* Stream.toReadableStreamEffect(settled) });
});

/** Trigger.dev answered the read with a 404: settle as an unreadable run. */
const triggerNotFound = (thread: StreamThread, runId: string) =>
  Effect.flatMap(lookupTriggerAgentRun(runId, thread), (lookup) => unreadableRunResponse(thread, runId, lookup));
