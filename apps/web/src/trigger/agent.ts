import { api } from "@autopr/backend/convex/_generated/api";
import type { RunOutcome } from "@autopr/backend/convex/lib/autopilot";
import { task } from "@trigger.dev/sdk";
import { streamText } from "ai";
import { Cause, Duration, Effect, Exit, Predicate, Ref, Schedule, Schema, Semaphore, Stream } from "effect";

import { revokeAgentModelGrant } from "#/lib/agent-auth-runtime-server";
import { type AutopilotRunFinished, releaseAutopilotPublishAs } from "#/lib/autopilot-server";
import { triggerAutopilotAfterRun } from "#/lib/autopilot-trigger";
import { makeCrewPort, pilotBaseNote } from "#/lib/pilot-server";
import { triggerPilotWake } from "#/lib/pilot-trigger";
import { makeAgentTurnDrive } from "#/lib/agent-drive";
import { agentRunIssueFromError } from "#/lib/agent-run-issue";
import { makeAgentTurn, makeAgentTurnTools } from "#/lib/agent-turn";
import { finalizeAgentUIMessageStream } from "#/lib/agent-ui-stream";
import { cachedUntilFailure } from "#/lib/workos-vault-store";
import { responseMessagesToAssistantParts } from "#/lib/chat-messages";
import { type SandboxGithubLogin, githubTurnContext, holdGithubLogin, signInSandboxToGithub, signOutSandboxFromGithub } from "#/lib/sandbox-github-signin-server";
import { ServerRuntime, type ServerServices } from "#/lib/server-runtime";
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

const wakePilot = ({ pilot, model }: AgentTaskOptions) =>
  pilot
    ? Effect.tryPromise(() => triggerPilotWake({
        pilotThreadId: pilot.threadId,
        authorId: model.credentialsGrantContext.userId,
        organizationId: pilot.organizationId,
      })).pipe(
        Effect.retry({ times: 3, schedule: Schedule.exponential("1 second") }),
        Effect.catch((error) => Effect.logError("Failed to wake the Pilot after the run", error)),
      )
    : Effect.void;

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
    Effect.andThen(wakePilot(options)),
    Effect.catchTag("PersistenceGrantInvalid", () => Effect.void),
  );

const describedFailure = (error: unknown): unknown =>
  error instanceof AgentStreamError || error instanceof ModelStreamError ? describedFailure(error.cause) : error;

const recordRunIssue = Effect.fn("recordRunIssue")(function* (options: AgentTaskOptions, error: unknown, run: AgentRunAttempt) {
  const issue = yield* agentRunIssueFromError(describedFailure(error), run.runId, run.attempt);
  return yield* AgentConvex.use((convex) => convex.action(api.threads.recordAgentRunIssueFromAgent, { ...grantArgs(options), issue })).pipe(
    Effect.flatMap(continueAutopilot),
    Effect.andThen(wakePilot(options)),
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
  const pilot = options.pilot?.role === "pilot"
    ? {
        owner: { authorId: options.model.credentialsGrantContext.userId, organizationId: options.pilot.organizationId },
        identity: { projectId: options.projectId, threadId: options.threadId, name: options.pilot.name },
      }
    : undefined;
  yield* convex.action(api.threads.markTaskTurnStartedFromAgent, { ...grantArgs(options), runId, sandboxId: options.sandboxId });
  const [github, latestBase] = yield* Effect.all([
    options.sandboxId
      ? Effect.map(signInForTurn({ sandboxId: options.sandboxId, holder: runId, userId: options.model.credentialsGrantContext.userId }), githubTurnContext)
      : Effect.succeed(undefined),
    pilot ? pilotBaseNote(pilot.owner, pilot.identity) : Effect.succeed(undefined),
  ], { concurrency: "unbounded" });
  const abort = yield* Effect.acquireRelease(
    Effect.sync(() => new AbortController()),
    (controller) => Effect.sync(() => controller.abort()),
  );
  const saveDrive = yield* Ref.make(Effect.succeed(true));
  const savingDrive = yield* Semaphore.make(1);
  const turnTools = yield* makeAgentTurnTools(options, pilot
    ? makeCrewPort(pilot.owner, pilot.identity, Effect.flatten(Ref.get(saveDrive)).pipe(savingDrive.withPermits(1)))
    : undefined);
  const turn = yield* makeAgentTurn({
    context: { ...options, machineContext: [options.machineContext, github, latestBase].filter(Boolean).join("\n") || undefined },
    turnTools,
    transport: "task",
    messages,
    signal: abort.signal,
    onSandboxReady: convex.action(api.threads.markSandboxAwakeFromAgent, grantArgs(options)).pipe(
      Effect.catch((error) => Effect.logWarning("Could not record that the sandbox is awake", error)),
    ),
    drive: yield* makeAgentTurnDrive(grantArgs(options)),
  });
  yield* Ref.set(saveDrive, turn.saveDrive);
  const result = streamText(turn.options);
  const modelResult = <A>(evaluate: () => PromiseLike<A>) =>
    Effect.tryPromise({ try: evaluate, catch: (cause) => new ModelStreamError({ cause }) });

  const uiStream = finalizeAgentUIMessageStream(
    Stream.fromReadableStream({
      evaluate: () => result.toUIMessageStream({ sendStart: false, sendFinish: false }),
      onError: (cause) => new ModelStreamError({ cause }),
    }),
    Effect.flatMap(modelResult(() => result.steps), turn.usage),
    (metadata) => Effect.flatMap(Effect.all([
      modelResult(() => result.responseMessages),
      Effect.flatMap(modelResult(() => result.steps), turn.metrics),
    ]), ([responseMessages, metrics]) =>
      AgentConvex.use((convex) => convex.action(api.messages.patchAssistantFromAgent, {
        ...grantArgs(options),
        metrics,
        parts: responseMessagesToAssistantParts(responseMessages),
        metadata,
      }))),
  );
  const readable = Stream.toReadableStreamWith(uiStream, yield* Effect.context<AgentConvex>(), { signal: abort.signal });
  yield* AgentUIStream.use((stream) => stream.pipe(readable)).pipe(Effect.ensuring(Effect.asVoid(turn.saveDrive).pipe(savingDrive.withPermits(1))));
}, Effect.scoped);

const GITHUB_TOKEN_SYNC = Duration.minutes(2);

const onServer = <A, E>(effect: Effect.Effect<A, E, ServerServices>) =>
  Effect.tryPromise(() => ServerRuntime.runPromise(effect));

const signInForTurn = (login: SandboxGithubLogin) => holdGithubLogin({
  signIn: onServer(signInSandboxToGithub(login)),
  signOut: onServer(signOutSandboxFromGithub(login)),
  every: GITHUB_TOKEN_SYNC,
});

const grantReleases = new WeakMap<AgentTaskPayload, Effect.Effect<void, unknown>>();

const releaseModelGrant = Effect.fnUntraced(function* (payload: AgentTaskPayload) {
  let release = grantReleases.get(payload);
  if (!release) {
    release = yield* cachedUntilFailure(revokeAgentModelGrant(payload.options.model));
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
