import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import { runs, type AnyRetrieveRunResult } from "@trigger.dev/sdk";
import { Clock, Context, Effect, Layer, Option, Predicate, Schedule, Schema } from "effect";

import { triggerAutopilotAfterRun } from "#/lib/autopilot-trigger";
import { triggerPilotWake } from "#/lib/pilot-trigger";
import { ConvexServer } from "#/lib/convex-server";
import { AGENT_TASK_ID, agentRunTags } from "#/lib/trigger-agent-contract";

export type TriggerAgentRun = AnyRetrieveRunResult;

export type TriggerAgentRunLookup =
  | { status: "found"; run: TriggerAgentRun }
  | { status: "not-found" }
  | { status: "mismatch" };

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

export const triggerCall = <A>(evaluate: (signal: AbortSignal) => PromiseLike<A>) =>
  Effect.tryPromise({ try: evaluate, catch: (cause) => TriggerError.fromCause(cause) });

export class TriggerRuns extends Context.Service<TriggerRuns, {
  retrieve(runId: string): Effect.Effect<Option.Option<TriggerAgentRun>, TriggerError>;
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

export const lookupTriggerAgentRun = Effect.fn("lookupTriggerAgentRun")(function* (
  runId: string,
  thread: { projectId: string; threadId: string },
) {
  const run = yield* TriggerRuns.use((triggerRuns) => triggerRuns.retrieve(runId));
  if (Option.isNone(run)) return { status: "not-found" } satisfies TriggerAgentRunLookup;
  const runTags = new Set(run.value.tags);
  if (run.value.taskIdentifier !== AGENT_TASK_ID || agentRunTags(thread).some((tag) => !runTags.has(tag))) {
    return { status: "mismatch" } satisfies TriggerAgentRunLookup;
  }
  return { status: "found", run: run.value } satisfies TriggerAgentRunLookup;
});

export const reconcileThreadWithTriggerRun = Effect.fn("reconcileThreadWithTriggerRun")(function* (
  threadId: string,
  runId: string,
  run: TriggerAgentRun | null,
) {
  const convex = yield* ConvexServer;
  const assistantMessageId = run?.metadata?.assistantMessageId;
  const followUp =
    run?.isFailed && !run.isCancelled
      ? yield* convex.mutation(api.threads.recordAgentRunIssue, {
          threadId,
          issue: {
            runId,
            attempt: run.attemptCount > 0 ? run.attemptCount : undefined,
            retryCount: run.attemptCount > 0 ? Math.max(0, run.attemptCount - 1) : undefined,
            message: triggerRunFailureMessage(run.error),
            errorStack: run.error?.stackTrace,
            occurredAt: run.finishedAt?.getTime() ?? (yield* Clock.currentTimeMillis),
          },
        })
      : yield* convex.mutation(api.threads.markRunFinished, {
          threadId,
          runId,
          cancelledAssistantMessageId:
            run?.isCancelled && typeof assistantMessageId === "string"
              ? assistantMessageId
              : undefined,
        });
  if (followUp) {
    yield* triggerCall(() => triggerAutopilotAfterRun(followUp)).pipe(
      Effect.retry({ times: 3, schedule: Schedule.exponential("1 second") }),
      Effect.catch((error) =>
        Effect.logError("Failed to continue autopilot after run reconciliation", error),
      ),
    );
  }
  const thread = yield* convex.query(api.threads.get, { threadId });
  const pilot = thread?.pilot
    ? thread
    : thread?.pilotThreadId ? yield* convex.query(api.threads.get, { threadId: thread.pilotThreadId }) : null;
  if (pilot?.pilot) {
    const wake = { pilotThreadId: pilot.threadId, authorId: pilot.authorId, organizationId: pilot.pilot.organizationId };
    yield* triggerCall(() => triggerPilotWake(wake)).pipe(
      Effect.catch((error) => Effect.logError("Failed to wake the Pilot after run reconciliation", error)),
    );
  }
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
