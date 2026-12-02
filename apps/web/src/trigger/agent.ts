import {
  harnessChunks,
  harnessEvents,
  harnessMessageParts,
  harnessOutcome,
  harnessPromptStatus,
  HarnessTurn,
  interruptHarness,
  prepareTurnMachine,
  promptHarness,
  writeSandboxFile,
  type EmittedParts,
  type HarnessOutcome,
} from "@autopr/agent";
import { BoatApi, SANDBOX_HOME, Sandboxes } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import type { RunOutcome } from "@autopr/backend/convex/lib/autopilot";
import { threadArtifactsDir } from "@autopr/shared/workspace-artifacts";
import { task } from "@trigger.dev/sdk";
import type { UIMessageChunk } from "ai";
import { Cause, Clock, Duration, Effect, Exit, Predicate, Schedule, Schema, Stream } from "effect";

import { makeAgentTurnDrive } from "#/lib/agent-drive";
import { agentRunIssueFromError } from "#/lib/agent-run-issue";
import { type AutopilotRunFinished, releaseAutopilotPublishAs } from "#/lib/autopilot-server";
import { triggerAutopilotAfterRun } from "#/lib/autopilot-trigger";
import { harnessPromptText } from "#/lib/harness-prompt";
import { pilotBaseNote } from "#/lib/pilot-server";
import { triggerPilotWake } from "#/lib/pilot-trigger";
import { formatPullRequestCiContext } from "#/lib/pull-request-ci";
import { type SandboxGithubLogin, githubTurnContext, holdGithubLogin, signInSandboxToGithub, signOutSandboxFromGithub } from "#/lib/sandbox-github-signin-server";
import { ServerRuntime, type ServerServices } from "#/lib/server-runtime";
import {
  AGENT_TASK_ID,
  type AgentPromptFile,
  type AgentTaskOptions,
  type AgentTaskPayload,
} from "#/lib/trigger-agent-contract";
import { AgentConvex } from "#/trigger/convex";
import { WorkerRuntime } from "#/trigger/runtime";
import { AgentStreamError, AgentUIStream } from "#/trigger/streams";

export class HarnessTurnFailed extends Schema.TaggedError<HarnessTurnFailed>()("HarnessTurnFailed", {
  message: Schema.String,
}) {}

export interface AgentRunAttempt {
  readonly runId: string;
  readonly attempt: number;
}

const grantArgs = ({ persistenceToken, threadId, assistantMessageId }: AgentTaskOptions) =>
  ({ persistenceToken, threadId, assistantMessageId });

const isAbortError = (error: unknown, depth = 0): boolean =>
  Predicate.isError(error) && (error.name === "AbortError" || (depth < 5 && isAbortError(error.cause, depth + 1)));

const isCancellation = (cause: Cause.Cause<unknown>) => Cause.hasInterrupts(cause) || isAbortError(Cause.squash(cause));

const wakePilot = ({ pilot, userId }: AgentTaskOptions) =>
  pilot
    ? Effect.tryPromise(() => triggerPilotWake({
        pilotThreadId: pilot.threadId,
        authorId: userId,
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
  error instanceof AgentStreamError ? describedFailure(error.cause) : error;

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
  function* <E, R>(options: AgentTaskOptions, run: AgentRunAttempt, turn: Effect.Effect<HarnessOutcome, E, R>) {
    yield* AgentUIStream.use((stream) => stream.append({ type: "start", messageId: options.assistantMessageId }));
    return yield* Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      let streamed = false;
      const finished = yield* Effect.exit(restore(Effect.gen(function* () {
        const outcome = yield* turn;
        streamed = true;
        if (outcome.status !== "failed") {
          return yield* markRunFinished(options, run.runId, outcome.status === "interrupted" ? "cancelled" : "succeeded");
        }
        const recorded = yield* recordRunIssue(options, new HarnessTurnFailed({ message: outcome.error ?? "The agent's turn failed." }), run);
        if (!recorded) yield* markRunFinished(options, run.runId, "failed");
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

const SAFE_FILE_NAME = /[^A-Za-z0-9._-]+/g;

const writeAttachments = Effect.fn("writeAttachments")(function* (sandboxId: string, threadId: string, files: readonly AgentPromptFile[]) {
  const batch = yield* Clock.currentTimeMillis;
  return yield* Effect.forEach(files, (file, index) => Effect.gen(function* () {
    const bytes = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(file.url, { signal });
        if (!response.ok) throw new Error(`Could not download ${file.filename ?? "an attachment"} (${response.status}).`);
        return new Uint8Array(await response.arrayBuffer());
      },
      catch: (cause) => new HarnessTurnFailed({ message: cause instanceof Error ? cause.message : "Could not download an attachment." }),
    });
    const name = (file.filename ?? `attachment-${index + 1}`).replace(SAFE_FILE_NAME, "-").slice(-120) || `attachment-${index + 1}`;
    const path = `${SANDBOX_HOME}/attachments/${threadId}/${batch}-${index + 1}-${name}`;
    yield* writeSandboxFile(sandboxId, path, bytes);
    return path;
  }), { concurrency: 4 });
});

const GITHUB_TOKEN_SYNC = Duration.minutes(2);

const onServer = <A, E>(effect: Effect.Effect<A, E, ServerServices>) =>
  Effect.tryPromise(() => ServerRuntime.runPromise(effect));

const signInForTurn = (login: SandboxGithubLogin) => holdGithubLogin({
  signIn: onServer(signInSandboxToGithub(login)),
  signOut: onServer(signOutSandboxFromGithub(login)),
  every: GITHUB_TOKEN_SYNC,
});

const postPrompt = Effect.fn("postHarnessPrompt")(function* (payload: AgentTaskPayload, runId: string, sandboxId: string, github: string) {
  const { options, prompt } = payload;
  const convex = yield* AgentConvex;
  const pilotNote = options.pilot?.role === "pilot"
    ? yield* pilotBaseNote(
        { authorId: options.userId, organizationId: options.pilot.organizationId },
        { projectId: options.projectId, threadId: options.threadId, name: options.pilot.name },
      )
    : undefined;
  const session = yield* Sandboxes.use((sandboxes) => sandboxes.session({
    cacheKey: options.sandboxCacheKey,
    sandboxId,
    workDir: options.sandboxWorkDir,
  }));
  yield* convex.action(api.threads.markSandboxAwakeFromAgent, grantArgs(options)).pipe(
    Effect.catch((error) => Effect.logWarning("Could not record that the sandbox is awake", error)),
  );
  const drive = yield* makeAgentTurnDrive(grantArgs(options));
  const machine = yield* prepareTurnMachine(session, { threadId: options.threadId, label: prompt.text }, drive.load);
  yield* Effect.forkScoped(drive.recordSkills(machine.skills));
  const attachments = yield* writeAttachments(sandboxId, options.threadId, prompt.files);
  const text = harnessPromptText({
    text: prompt.text,
    attachments,
    workDir: options.sandboxWorkDir,
    repository: options.repository,
    branch: options.repoBranch,
    baseBranch: options.repoBaseBranch,
    sideThread: options.sideThread,
    notes: [
      options.machineContext,
      github,
      options.pullRequestCi ? formatPullRequestCiContext(options.pullRequestCi) : undefined,
      pilotNote,
      options.pilot?.roster,
    ],
    machine,
    artifactsDir: `${options.sandboxWorkDir}/${threadArtifactsDir(options.threadId)}`,
  });
  const posted = yield* promptHarness(sandboxId, { ...options.harness, prompt: text, conversationId: options.conversationId });
  yield* convex.action(api.threads.recordHarnessPromptFromAgent, {
    ...grantArgs(options),
    runId,
    promptId: posted.promptId,
    conversationId: posted.conversationId,
  });
  return {
    promptId: posted.promptId,
    conversationId: posted.conversationId,
    saveDrive: machine.drive ? drive.save(machine.drive) : Effect.succeed(true),
  };
});

const pipeHarnessTurn = Effect.fn("pipeHarnessTurn")(function* (sandboxId: string, promptId: string) {
  const turn = new HarnessTurn();
  const emitted: EmittedParts = new Map();
  const chunks = harnessEvents(sandboxId, promptId).pipe(
    Stream.flatMap((line): Stream.Stream<UIMessageChunk> =>
      Stream.fromIterable(turn.apply(line) ? harnessChunks(turn.parts(), emitted) : [])),
    Stream.concat(Stream.suspend(() => Stream.fromIterable(harnessChunks(turn.parts(true), emitted)))),
  );
  const readable = Stream.toReadableStreamWith(chunks, yield* Effect.context<BoatApi>());
  yield* AgentUIStream.use((stream) => stream.pipe(readable));
  const outcome = turn.outcome ?? harnessOutcome((yield* harnessPromptStatus(sandboxId, promptId)).status);
  if (!outcome) return yield* new HarnessTurnFailed({ message: "The agent's event stream ended before its turn did." });
  return { turn, outcome };
});

export const streamHarnessTurn = Effect.fn("streamHarnessTurn")(function* (payload: AgentTaskPayload, runId: string) {
  const { options } = payload;
  const convex = yield* AgentConvex;
  const sandboxId = options.sandboxId;
  if (!sandboxId) return yield* new HarnessTurnFailed({ message: "This thread has no machine to run on." });
  yield* convex.action(api.threads.markTaskTurnStartedFromAgent, { ...grantArgs(options), runId, sandboxId });
  const github = githubTurnContext(yield* signInForTurn({ sandboxId, holder: runId, userId: options.userId }));
  const started = payload.resume
    ? { promptId: payload.resume.promptId, conversationId: options.conversationId, saveDrive: Effect.succeed(true) }
    : yield* postPrompt(payload, runId, sandboxId, github);
  const { turn, outcome } = yield* pipeHarnessTurn(sandboxId, started.promptId).pipe(
    Effect.onInterrupt(() => started.conversationId
      ? interruptHarness(sandboxId, started.conversationId).pipe(
          Effect.catch((error) => Effect.logWarning("Could not stop the agent in the sandbox", error)),
        )
      : Effect.void),
  );
  const completedAt = yield* Clock.currentTimeMillis;
  const metadata = {
    run: {
      startedAt: options.startedAt,
      completedAt,
      durationSeconds: Math.max(0, Math.round((completedAt - options.startedAt) / 1_000)),
    },
  };
  yield* convex.action(api.messages.patchAssistantFromAgent, {
    ...grantArgs(options),
    parts: harnessMessageParts(turn.parts(true)),
    metadata,
  });
  yield* started.saveDrive;
  yield* AgentUIStream.use((stream) => stream.append({ type: "message-metadata", messageMetadata: metadata }));
  yield* AgentUIStream.use((stream) => stream.append({ type: "finish" }));
  return outcome;
}, Effect.scoped);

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
  })),
  onCancel: ({ payload, ctx }) => WorkerRuntime.runPromise(finishCancelledRun(payload.options, ctx.run.id)),
  run: (payload: AgentTaskPayload, { ctx, signal }) => WorkerRuntime.runPromise(
    settleAgentRun(payload.options, attemptOf(ctx), streamHarnessTurn(payload, ctx.run.id)).pipe(
      Effect.as({ ok: true as const }),
    ),
    { signal },
  ),
});
