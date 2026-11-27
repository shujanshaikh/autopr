import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import { runs, type AnyRetrieveRunResult } from "@trigger.dev/sdk";
import { Clock, Context, Effect, Layer, Option, Predicate, Schema } from "effect";

import { ConvexServer } from "#/lib/convex-server";
import { AGENT_TASK_ID, agentRunTags } from "#/lib/trigger-agent-contract";

export type TriggerAgentRun = AnyRetrieveRunResult;

export type TriggerAgentRunLookup =
  | { status: "found"; run: TriggerAgentRun }
  | { status: "not-found" }
  | { status: "mismatch" };

/** A Trigger.dev SDK call failed; `status` is the HTTP status Trigger.dev answered with. */
export class TriggerError extends Schema.TaggedError<TriggerError>()("TriggerError", {
  message: Schema.String,
  status: Schema.optional(Schema.Number),
  cause: Schema.Defect(),
}) {
  static fromCause(cause: unknown) {
    return new TriggerError({
      message: cause instanceof Error ? cause.message : "Trigger.dev request failed.",
      status: Predicate.hasProperty(cause, "status") && Predicate.isNumber(cause.status) ? cause.status : undefined,
      cause,
    });
  }

  get notFound() {
    return this.status === 404;
  }
}

/** Calls the Trigger.dev SDK, which reads its credentials from the environment. */
export const triggerCall = <A>(evaluate: (signal: AbortSignal) => PromiseLike<A>) =>
  Effect.tryPromise({ try: evaluate, catch: (cause) => TriggerError.fromCause(cause) });

/** Trigger.dev agent runs: reads them, a missing run being none, and cancels them. */
export class TriggerRuns extends Context.Service<TriggerRuns, {
  retrieve(runId: string): Effect.Effect<Option.Option<TriggerAgentRun>, TriggerError>;
  /** Cancels a run; one Trigger.dev no longer knows counts as cancelled. */
  cancel(runId: string): Effect.Effect<void, TriggerError>;
}>()("@autopr/web/lib/trigger-agent-run-server/TriggerRuns") {
  static readonly layer = Layer.succeed(TriggerRuns, TriggerRuns.of({
    retrieve: (runId) => triggerCall(() => runs.retrieve(runId)).pipe(
      Effect.map(Option.some),
      Effect.catchIf((error) => error.notFound, () => Effect.succeedNone),
      Effect.withSpan("TriggerRuns.retrieve"),
    ),
    cancel: (runId) => triggerCall(() => runs.cancel(runId)).pipe(
      Effect.asVoid,
      Effect.catchIf((error) => error.notFound, () => Effect.void),
      Effect.withSpan("TriggerRuns.cancel"),
    ),
  }));
}

/** Finds an agent run of this thread; a run of another task or thread is a `mismatch`. */
export const lookupTriggerAgentRun = Effect.fn("lookupTriggerAgentRun")(function* (
  runId: string,
  thread: { projectId: string; threadId: string },
) {
  const run = yield* TriggerRuns.use((triggerRuns) => triggerRuns.retrieve(runId));
  if (Option.isNone(run)) return { status: "not-found" } satisfies TriggerAgentRunLookup;
  if (run.value.taskIdentifier !== AGENT_TASK_ID || agentRunTags(thread).some((tag) => !run.value.tags.includes(tag))) {
    return { status: "mismatch" } satisfies TriggerAgentRunLookup;
  }
  return { status: "found", run: run.value } satisfies TriggerAgentRunLookup;
});

/** Settles the thread with how its run ended: a failure is recorded as the run's issue, anything else just finishes it. */
export const reconcileThreadWithTriggerRun = Effect.fn("reconcileThreadWithTriggerRun")(function* (
  threadId: string,
  runId: string,
  run: TriggerAgentRun | null,
) {
  const convex = yield* ConvexServer;
  // Trigger marks CANCELED as both completed and failed. Cancellation is a
  // user-controlled terminal state, not an agent failure to surface.
  if (run?.isFailed && !run.isCancelled) {
    yield* convex.mutation(api.threads.recordAgentRunIssue, {
      threadId,
      issue: {
        runId,
        attempt: run.attemptCount > 0 ? run.attemptCount : undefined,
        retryCount: run.attemptCount > 0 ? Math.max(0, run.attemptCount - 1) : undefined,
        message: triggerRunFailureMessage(run.error),
        errorStack: run.error?.stackTrace,
        occurredAt: run.finishedAt?.getTime() ?? (yield* Clock.currentTimeMillis),
      },
    });
    return;
  }
  yield* convex.mutation(api.threads.markRunFinished, { threadId, runId });
});

type TriggerRunError = {
  message?: string;
  stackTrace?: string;
};

const EXCEPTION_HEADER = /^[\w$.]*(?:Error|Exception)\b.*/;

function stackSummary(stackTrace: string | undefined): string | undefined {
  return stackTrace
    ?.split("\n")
    .map((line) => line.trim())
    .find((line) => EXCEPTION_HEADER.test(line));
}

/** Prefer the task's root exception over Trigger.dev's generic wrapper text. */
export function triggerRunFailureMessage(error: TriggerRunError | undefined): string {
  const message = error?.message?.trim();
  const generic =
    !message ||
    /trigger\.dev internal error/i.test(message) ||
    /TASK_RUN_[A-Z_]+/.test(message);

  if (generic) {
    const summary = stackSummary(error?.stackTrace);
    if (summary) return summary;
    return "Trigger.dev reported that the agent run failed.";
  }

  return message;
}
