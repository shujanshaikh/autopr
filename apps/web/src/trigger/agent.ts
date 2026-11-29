import { api } from "@autopr/backend/convex/_generated/api";
import type { RunOutcome } from "@autopr/backend/convex/lib/autopilot";
import { task } from "@trigger.dev/sdk";
import { streamText } from "ai";
import { Cause, Effect, Exit, Option, Predicate, Schedule, Schema, Stream } from "effect";

import { revokeAgentModelGrant } from "#/lib/agent-auth-runtime-server";
import { type AutopilotRunFinished, releaseAutopilotPublishAs } from "#/lib/autopilot-server";
import { triggerAutopilotAfterRun } from "#/lib/autopilot-trigger";
import { makeAgentTurnDrive } from "#/lib/agent-drive";
import { agentRunIssueFromError } from "#/lib/agent-run-issue";
import { agentPlanChunks, agentPlanPart } from "#/lib/agent-plan";
import { makeAgentTurn, makeAgentTurnTools, withAgentPlan } from "#/lib/agent-turn";
import { finalizeAgentUIMessageStream } from "#/lib/agent-ui-stream";
import { cachedUntilFailure } from "#/lib/workos-vault-store";
import { responseMessagesToAssistantParts } from "#/lib/chat-messages";
import { ServerRuntime } from "#/lib/server-runtime";
import {
  AGENT_TASK_ID,
  type AgentTaskOptions,
  type AgentTaskPayload,
} from "#/lib/trigger-agent-contract";
import { AgentConvex } from "#/trigger/convex";
import { WorkerRuntime } from "#/trigger/runtime";
import { AgentStreamError, AgentUIStream } from "#/trigger/streams";

export class ModelStreamError extends Schema.TaggedError<ModelStreamError>()("ModelStreamError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

export interface AgentRunAttempt {
  readonly runId: string;
  readonly attempt: number;
}

const grantArgs = ({ persistenceToken, threadId, assistantMessageId }: AgentTaskOptions) =>
  ({ persistenceToken, threadId, assistantMessageId });

const isAbortError = (error: unknown, depth = 0): boolean =>
  Predicate.isError(error) && (error.name === "AbortError" || (depth < 5 && isAbortError(error.cause, depth + 1)));

const isCancellation = (cause: Cause.Cause<unknown>) => Cause.hasInterrupts(cause) || isAbortError(Cause.squash(cause));

const continueAutopilot = (followUp: AutopilotRunFinished | null) =>
  followUp
    ? Effect.tryPromise(() => triggerAutopilotAfterRun(followUp)).pipe(
        Effect.retry({ times: 3, schedule: Schedule.exponential("1 second") }),
        Effect.catch((error) => Effect.logError("Failed to continue autopilot after the run", error).pipe(
          Effect.andThen(followUp.automatic
            ? Effect.tryPromise(() => ServerRuntime.runPromise(releaseAutopilotPublishAs(followUp))).pipe(
                Effect.catch((releaseError) => Effect.logError("Failed to release the autopilot publish lease", releaseError)),
              )
            : Effect.void),
        )),
      )
    : Effect.void;

const markRunFinished = (options: AgentTaskOptions, runId: string, outcome: RunOutcome) =>
  AgentConvex.use((convex) => convex.action(api.threads.markRunFinishedFromAgent, { ...grantArgs(options), runId, outcome })).pipe(
    Effect.flatMap(continueAutopilot),
    Effect.catchTag("PersistenceGrantInvalid", () => Effect.void),
  );

const describedFailure = (error: unknown): unknown =>
  error instanceof AgentStreamError || error instanceof ModelStreamError ? describedFailure(error.cause) : error;

const recordRunIssue = Effect.fn("recordRunIssue")(function* (options: AgentTaskOptions, error: unknown, run: AgentRunAttempt) {
  const issue = yield* agentRunIssueFromError(describedFailure(error), run.runId, run.attempt);
  return yield* AgentConvex.use((convex) => convex.action(api.threads.recordAgentRunIssueFromAgent, { ...grantArgs(options), issue })).pipe(
    Effect.flatMap(continueAutopilot),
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

export const settleAgentRun = Effect.fn("settleAgentRun")(
  function* <E, R>(options: AgentTaskOptions, run: AgentRunAttempt, turn: Effect.Effect<void, E, R>) {
    yield* AgentUIStream.use((stream) => stream.append({ type: "start", messageId: options.assistantMessageId }));
    return yield* Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      let streamed = false;
      const finished = yield* Effect.exit(restore(Effect.gen(function* () {
        yield* turn;
        streamed = true;
        yield* markRunFinished(options, run.runId, "succeeded");
      })));
      if (Exit.isSuccess(finished)) return;

      const cancelled = isCancellation(finished.cause);
      const settled = cancelled ? false : yield* recordRunIssue(options, Cause.squash(finished.cause), run);
      if (!streamed && !cancelled) yield* closeStream("Failed to close assistant stream");
      if (!settled) {
        yield* markRunFinished(options, run.runId, cancelled ? "cancelled" : "failed").pipe(
          Effect.catchIf(() => cancelled, () => Effect.void),
        );
      }
      return yield* finished;
    }));
  },
);

const streamAgentTurn = Effect.fn("streamAgentTurn")(function* ({ messages, options }: AgentTaskPayload, runId: string) {
  const convex = yield* AgentConvex;
  yield* convex.action(api.threads.markTaskTurnStartedFromAgent, { ...grantArgs(options), runId, sandboxId: options.sandboxId });
  const abort = yield* Effect.acquireRelease(
    Effect.sync(() => new AbortController()),
    (controller) => Effect.sync(() => controller.abort()),
  );
  const turnTools = yield* makeAgentTurnTools(options);
  const turn = yield* makeAgentTurn({
    context: options,
    turnTools,
    transport: "task",
    messages,
    signal: abort.signal,
    onSandboxReady: convex.action(api.threads.markSandboxAwakeFromAgent, grantArgs(options)).pipe(
      Effect.catch((error) => Effect.logWarning("Could not record that the sandbox is awake", error)),
    ),
    drive: yield* makeAgentTurnDrive(grantArgs(options)),
  });
  const plan = yield* turn.plan;
  const planCallId = `plan-${options.assistantMessageId}`;
  const result = streamText(withAgentPlan(turn.options, plan));
  const modelResult = <A>(evaluate: () => PromiseLike<A>) =>
    Effect.tryPromise({ try: evaluate, catch: (cause) => new ModelStreamError({ cause }) });

  const uiStream = finalizeAgentUIMessageStream(
    Stream.fromIterable(Option.match(plan, { onNone: () => [], onSome: (value) => agentPlanChunks(value, planCallId) })).pipe(
      Stream.concat(Stream.fromReadableStream({
        evaluate: () => result.toUIMessageStream({ sendStart: false, sendFinish: false }),
        onError: (cause) => new ModelStreamError({ cause }),
      })),
    ),
    Effect.flatMap(modelResult(() => result.steps), turn.usage),
    (metadata) => Effect.flatMap(Effect.all([
      modelResult(() => result.responseMessages),
      Effect.flatMap(modelResult(() => result.steps), turn.metrics),
    ]), ([responseMessages, metrics]) =>
      AgentConvex.use((convex) => convex.action(api.messages.patchAssistantFromAgent, {
        ...grantArgs(options),
        metrics,
        parts: [
          ...Option.match(plan, { onNone: () => [], onSome: (value) => [agentPlanPart(value, planCallId), { type: "step-start" as const }] }),
          ...responseMessagesToAssistantParts(responseMessages),
        ],
        metadata,
      }))),
  );
  const readable = Stream.toReadableStreamWith(uiStream, yield* Effect.context<AgentConvex>(), { signal: abort.signal });
  yield* AgentUIStream.use((stream) => stream.pipe(readable)).pipe(Effect.ensuring(turn.saveDrive));
}, Effect.scoped);

const grantReleases = new WeakMap<AgentTaskPayload, Effect.Effect<void, unknown>>();

const releaseModelGrant = Effect.fnUntraced(function* (payload: AgentTaskPayload) {
  let release = grantReleases.get(payload);
  if (!release) {
    const { model, planningModel } = payload.options;
    release = yield* cachedUntilFailure(Effect.forEach(
      planningModel ? [model, planningModel] : [model],
      revokeAgentModelGrant,
      { discard: true },
    ));
    grantReleases.set(payload, release);
  }
  yield* release;
}, Effect.catch((error) => Effect.logError("Failed to revoke the model credential grant", error)));

const finishCancelledRun = (options: AgentTaskOptions, runId: string) =>
  Effect.all([
    closeStream("Failed to close cancelled assistant stream"),
    markRunFinished(options, runId, "cancelled").pipe(
      Effect.catch((error) => Effect.logError("Failed to mark cancelled agent run as finished", error)),
    ),
  ], { concurrency: "unbounded", discard: true });

const attemptOf = (ctx: { run: { id: string }; attempt: { number: number } }): AgentRunAttempt =>
  ({ runId: ctx.run.id, attempt: ctx.attempt.number });

export const agentTask = task<typeof AGENT_TASK_ID, AgentTaskPayload, { ok: true }>({
  id: AGENT_TASK_ID,
  machine: "small-1x",
  retry: {
    maxAttempts: 1,
  },
  onFailure: ({ payload, error, ctx, signal }) => WorkerRuntime.runPromise(Effect.gen(function* () {
    if (signal.aborted || isAbortError(error)) return;
    yield* recordRunIssue(payload.options, error, attemptOf(ctx));
  }).pipe(Effect.ensuring(releaseModelGrant(payload)))),
  onCancel: ({ payload, ctx }) => WorkerRuntime.runPromise(
    finishCancelledRun(payload.options, ctx.run.id).pipe(Effect.ensuring(releaseModelGrant(payload))),
  ),
  run: (payload: AgentTaskPayload, { ctx, signal }) => WorkerRuntime.runPromise(
    settleAgentRun(payload.options, attemptOf(ctx), streamAgentTurn(payload, ctx.run.id)).pipe(
      Effect.as({ ok: true as const }),
      Effect.ensuring(releaseModelGrant(payload)),
    ),
    { signal },
  ),
});
