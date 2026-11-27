import { api } from "@autopr/backend/convex/_generated/api";
import { task } from "@trigger.dev/sdk";
import { streamText } from "ai";
import { Cause, Effect, Exit, Predicate, Schema, Stream } from "effect";

import { revokeAgentModelGrant } from "#/lib/agent-auth-runtime-server";
import { agentRunIssueFromError } from "#/lib/agent-run-issue";
import { makeAgentTurn, makeAgentTurnTools } from "#/lib/agent-turn";
import { finalizeAgentUIMessageStream } from "#/lib/agent-ui-stream";
import { cachedUntilFailure } from "#/lib/workos-vault-store";
import { responseMessagesToAssistantParts } from "#/lib/chat-messages";
import {
  AGENT_TASK_ID,
  type AgentTaskOptions,
  type AgentTaskPayload,
} from "#/lib/trigger-agent-contract";
import { AgentConvex } from "#/trigger/convex";
import { WorkerRuntime } from "#/trigger/runtime";
import { AgentStreamError, AgentUIStream } from "#/trigger/streams";

/** The model stream failed, or its result could not be read; `cause` is the AI SDK's error. */
export class ModelStreamError extends Schema.TaggedError<ModelStreamError>()("ModelStreamError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

/** The Trigger.dev run a task hook belongs to. */
export interface AgentRunAttempt {
  readonly runId: string;
  readonly attempt: number;
}

const grantArgs = ({ persistenceToken, threadId, assistantMessageId }: AgentTaskOptions) =>
  ({ persistenceToken, threadId, assistantMessageId });

const isAbortError = (error: unknown, depth = 0): boolean =>
  Predicate.isError(error) && (error.name === "AbortError" || (depth < 5 && isAbortError(error.cause, depth + 1)));

/** A user-requested stop: the run was interrupted, or the turn ended with an abort. */
const isCancellation = (cause: Cause.Cause<unknown>) => Cause.hasInterrupts(cause) || isAbortError(Cause.squash(cause));

/** Marks the run finished. A consumed grant means it already settled, which is just as finished. */
const markRunFinished = (options: AgentTaskOptions, runId: string) =>
  AgentConvex.use((convex) => convex.action(api.threads.markRunFinishedFromAgent, { ...grantArgs(options), runId })).pipe(
    Effect.catchTag("PersistenceGrantInvalid", () => Effect.void),
  );

/** The foreign error a stream or model failure wraps, which carries the readable message and run fields. */
const describedFailure = (error: unknown): unknown =>
  error instanceof AgentStreamError || error instanceof ModelStreamError ? describedFailure(error.cause) : error;

/**
 * Records the failure on the thread; whether that settled the run. A consumed
 * grant answers false, and the run is still marked finished. Never fails: a
 * failure that cannot be described or recorded is logged.
 */
const recordRunIssue = Effect.fn("recordRunIssue")(function* (options: AgentTaskOptions, error: unknown, run: AgentRunAttempt) {
  const issue = yield* agentRunIssueFromError(describedFailure(error), run.runId, run.attempt);
  return yield* AgentConvex.use((convex) => convex.action(api.threads.recordAgentRunIssueFromAgent, { ...grantArgs(options), issue })).pipe(
    Effect.as(true),
    Effect.catchTag("PersistenceGrantInvalid", () => Effect.succeed(false)),
  );
}, Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
  ? Effect.failCause(cause)
  : Effect.as(Effect.logError("Failed to record agent run issue", Cause.squash(cause)), false)));

const closeStream = (failureMessage: string) =>
  AgentUIStream.use((stream) => stream.append({ type: "finish" })).pipe(
    Effect.catch((error) => Effect.logError(failureMessage, error)),
  );

/**
 * Runs `turn` between the run's start and finish markers, then settles the
 * run: a failure is recorded on the thread unless the run was cancelled, an
 * unfinished stream is closed unless the run was cancelled, and the run is
 * marked finished unless that already happened. Fails with the turn's
 * failure, or with a failure to mark the run finished.
 */
export const settleAgentRun = <E, R>(options: AgentTaskOptions, run: AgentRunAttempt, turn: Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    yield* AgentUIStream.use((stream) => stream.append({ type: "start", messageId: options.assistantMessageId }));
    return yield* Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      let streamed = false;
      const finished = yield* Effect.exit(restore(Effect.gen(function* () {
        yield* turn;
        streamed = true;
        yield* markRunFinished(options, run.runId);
      })));
      if (Exit.isSuccess(finished)) return;

      const cancelled = isCancellation(finished.cause);
      const settled = cancelled ? false : yield* recordRunIssue(options, Cause.squash(finished.cause), run);
      if (!streamed && !cancelled) yield* closeStream("Failed to close assistant stream");
      if (!settled) {
        yield* markRunFinished(options, run.runId).pipe(Effect.catchIf(() => cancelled, () => Effect.void));
      }
      return yield* finished;
    }));
  }).pipe(Effect.withSpan("settleAgentRun"));

/** Streams one turn to the run's UI stream and persists the response. Ending it aborts the model stream. */
const streamAgentTurn = Effect.fn("streamAgentTurn")(function* ({ messages, options }: AgentTaskPayload) {
  const abort = yield* Effect.acquireRelease(
    Effect.sync(() => new AbortController()),
    (controller) => Effect.sync(() => controller.abort()),
  );
  const turnTools = yield* makeAgentTurnTools(options);
  const turn = yield* makeAgentTurn({ context: options, turnTools, transport: "task", messages, signal: abort.signal });
  const result = streamText(turn.options);
  const modelResult = <A>(evaluate: () => PromiseLike<A>) =>
    Effect.tryPromise({ try: evaluate, catch: (cause) => new ModelStreamError({ cause }) });

  const uiStream = finalizeAgentUIMessageStream(
    Stream.fromReadableStream({
      evaluate: () => result.toUIMessageStream({ sendStart: false, sendFinish: false }),
      onError: (cause) => new ModelStreamError({ cause }),
    }),
    Effect.flatMap(modelResult(() => result.steps), turn.usage),
    (metadata) => Effect.flatMap(modelResult(() => result.responseMessages), (responseMessages) =>
      AgentConvex.use((convex) => convex.action(api.messages.patchAssistantFromAgent, {
        ...grantArgs(options),
        parts: responseMessagesToAssistantParts(responseMessages),
        metadata,
      }))),
  );
  // Ending the turn stops the stream, so a stopped or failed pipe never persists a response.
  const readable = Stream.toReadableStreamWith(uiStream, yield* Effect.context<AgentConvex>(), { signal: abort.signal });
  yield* AgentUIStream.use((stream) => stream.pipe(readable));
}, Effect.scoped);

const grantReleases = new WeakMap<AgentTaskPayload, Effect.Effect<void, unknown>>();

/**
 * run, onFailure, and onCancel each receive the same payload object and each
 * must leave the grant revoked, so the grant is revoked once per payload and
 * overlapping hooks share that revocation. A failed revocation is logged and
 * retried by the next hook.
 */
const releaseModelGrant = (payload: AgentTaskPayload) => Effect.gen(function* () {
  let release = grantReleases.get(payload);
  if (!release) {
    release = yield* cachedUntilFailure(revokeAgentModelGrant(payload.options.model));
    grantReleases.set(payload, release);
  }
  yield* release;
}).pipe(Effect.catch((error) => Effect.logError("Failed to revoke the model credential grant", error)));

/** A cancelled run's stream is closed and the run marked finished, both tolerating failure. */
const finishCancelledRun = (options: AgentTaskOptions, runId: string) =>
  Effect.all([
    closeStream("Failed to close cancelled assistant stream"),
    markRunFinished(options, runId).pipe(
      Effect.catch((error) => Effect.logError("Failed to mark cancelled agent run as finished", error)),
    ),
  ], { concurrency: "unbounded", discard: true });

const attemptOf = (ctx: { run: { id: string }; attempt: { number: number } }): AgentRunAttempt =>
  ({ runId: ctx.run.id, attempt: ctx.attempt.number });

export const agentTask = task<typeof AGENT_TASK_ID, AgentTaskPayload, { ok: true }>({
  id: AGENT_TASK_ID,
  machine: "small-1x",
  retry: {
    // Retrying an LLM stream would replay UI chunks that were already delivered.
    // The AI provider still retries transient model requests within this run.
    maxAttempts: 1,
  },
  onFailure: ({ payload, error, ctx, signal }) => WorkerRuntime.runPromise(Effect.gen(function* () {
    // Trigger.dev can reach onFailure after its cancellation signal aborts
    // task code. A user-requested stop must not become a run issue.
    if (signal.aborted || isAbortError(error)) return;
    yield* recordRunIssue(payload.options, error, attemptOf(ctx));
  }).pipe(Effect.ensuring(releaseModelGrant(payload)))),
  // Trigger waits for onCancel hooks (within its cancellation timeout),
  // making this more reliable than depending on the run's own settling while
  // the managed worker is being torn down.
  onCancel: ({ payload, ctx }) => WorkerRuntime.runPromise(
    finishCancelledRun(payload.options, ctx.run.id).pipe(Effect.ensuring(releaseModelGrant(payload))),
  ),
  // Trigger's cancellation signal interrupts the run.
  run: (payload: AgentTaskPayload, { ctx, signal }) => WorkerRuntime.runPromise(
    settleAgentRun(payload.options, attemptOf(ctx), streamAgentTurn(payload)).pipe(
      Effect.as({ ok: true as const }),
      Effect.ensuring(releaseModelGrant(payload)),
    ),
    { signal },
  ),
});
