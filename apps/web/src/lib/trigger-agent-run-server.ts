import { activeRun, type ThreadRun } from "@autopr/shared/thread-run";
import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import { idempotencyKeys, runs, tasks, type AnyRetrieveRunResult } from "@trigger.dev/sdk";
import { MAX_RUN_RECOVERIES } from "@autopr/backend/convex/lib/agentRun";
import { Clock, Context, Effect, Layer, Option, Predicate, Schedule, Schema } from "effect";

import { triggerAutopilotAfterRun } from "#/lib/autopilot-trigger";
import { triggerPilotWake } from "#/lib/pilot-trigger";
import { triggerSubagentWake } from "#/lib/subagent-trigger";
import { ConvexServer } from "#/lib/convex-server";
import { AGENT_IDEMPOTENCY_KEY_TTL, AGENT_TASK_ID, agentRunTags } from "#/lib/trigger-agent-contract";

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

const TRIGGER_RUN_VISIBILITY_GRACE_MS = 30_000;

export function isTriggerRunVisibilityPending(
  thread: { run?: ThreadRun; updatedAt: number },
  runId: string,
  now: number,
) {
  return activeRun(thread)?.runId === runId && now - thread.updatedAt < TRIGGER_RUN_VISIBILITY_GRACE_MS;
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

const RecoverableRun = Schema.Struct({
  options: Schema.Struct({ threadId: Schema.String, assistantMessageId: Schema.String, projectId: Schema.String }),
  resume: Schema.optional(Schema.Struct({ from: Schema.String, handovers: Schema.Number, recoveries: Schema.Number })),
});

const recoverTurn = Effect.fn("recoverTurn")(function* (threadId: string, runId: string, run: TriggerAgentRun) {
  const convex = yield* ConvexServer;
  const thread = yield* convex.query(api.threads.get, { threadId });
  const threadRun = activeRun(thread);
  const payload: unknown = run.payload;
  const recoverable = Schema.decodeUnknownOption(RecoverableRun)(payload);
  if (threadRun?.runId !== runId || Option.isNone(recoverable) || !Predicate.isObject(payload)) return false;
  const { options, resume } = recoverable.value;
  const recoveries = (resume?.recoveries ?? 0) + 1;
  if (options.threadId !== threadId || threadRun.assistantMessageId !== options.assistantMessageId || recoveries > MAX_RUN_RECOVERIES) {
    return false;
  }
  const next = yield* triggerCall(async () => tasks.trigger(AGENT_TASK_ID, {
    ...payload,
    resume: { from: runId, handovers: resume?.handovers ?? 0, recoveries },
  }, {
    idempotencyKey: await idempotencyKeys.create(["agent-recovery", runId], { scope: "global" }),
    idempotencyKeyTTL: AGENT_IDEMPOTENCY_KEY_TTL,
    tags: agentRunTags({ projectId: options.projectId, threadId }),
    metadata: { projectId: options.projectId, threadId, assistantMessageId: options.assistantMessageId },
  }));
  const moved = yield* convex.mutation(api.threads.recoverRun, { threadId, fromRunId: runId, toRunId: next.id });
  if (!moved) {
    yield* TriggerRuns.use((triggerRuns) => triggerRuns.cancel(next.id)).pipe(Effect.ignore);
    return false;
  }
  yield* Effect.logInfo("Started a worker to continue a turn whose worker died").pipe(Effect.annotateLogs({ from: runId, to: next.id }));
  return true;
});

export const reconcileThreadWithTriggerRun = Effect.fn("reconcileThreadWithTriggerRun")(function* (
  threadId: string,
  runId: string,
  run: TriggerAgentRun | null,
  options: { readonly recover: boolean } = { recover: true },
) {
  const convex = yield* ConvexServer;
  if (options.recover && run?.isFailed && !run.isCancelled && (yield* recoverTurn(threadId, runId, run).pipe(
    Effect.catch((error) => Effect.as(Effect.logError("Could not recover the turn of a worker that died", error), false)),
  ))) {
    return;
  }
  const metadataMessageId = run?.metadata?.assistantMessageId;
  const assistantMessageId = typeof metadataMessageId === "string" ? metadataMessageId : undefined;
  const followUp =
    run?.isFailed && !run.isCancelled
      ? yield* convex.mutation(api.threads.recordAgentRunIssue, {
          threadId,
          assistantMessageId,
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
          cancelledAssistantMessageId: run?.isCancelled ? assistantMessageId : undefined,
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
  if (pilot?.pilot && !(run?.isCancelled && pilot === thread)) {
    const wake = { pilotThreadId: pilot.threadId, authorId: pilot.authorId, organizationId: pilot.pilot.organizationId };
    yield* triggerCall(() => triggerPilotWake(wake)).pipe(
      Effect.catch((error) => Effect.logError("Failed to wake the Pilot after run reconciliation", error)),
    );
  }
  const subagentWake = yield* convex.query(api.subagents.wakeTargets, { threadId, runId, stopped: run?.isCancelled });
  if (subagentWake) {
    const { authorId, organizationId } = subagentWake;
    yield* Effect.forEach(subagentWake.threadIds, (target) => triggerCall(() => triggerSubagentWake({
      threadId: target,
      authorId,
      ...(organizationId ? { organizationId } : {}),
    })).pipe(
      Effect.catch((error) => Effect.logError("Failed to wake a thread for its subagent reports after run reconciliation", error)),
    ), { discard: true });
  }
});

export const cancelTurnWorker = Effect.fn("cancelTurnWorker")(function* (
  thread: { projectId: string; threadId: string },
  runId: string,
  options: { readonly recover: boolean },
) {
  yield* TriggerRuns.use((triggerRuns) => triggerRuns.cancel(runId));
  const lookup = yield* lookupTriggerAgentRun(runId, thread);
  const run = lookup.status === "found" ? lookup.run : null;
  yield* reconcileThreadWithTriggerRun(thread.threadId, runId, run, options);
  return run;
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
