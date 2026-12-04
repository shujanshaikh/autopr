import {
  attachDrive,
  harnessChunks,
  harnessEvents,
  harnessMessageParts,
  harnessOutcome,
  harnessPromptStatus,
  HarnessTurn,
  interruptHarness,
  prepareTurnMachine,
  promptHarness,
  pilotInstructions,
  registerAutoprMcp,
  writeSandboxFile,
  type EmittedParts,
  type HarnessOutcome,
} from "@autopr/agent";
import { BoatApi, SANDBOX_HOME, Sandboxes, type SandboxSession } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { hashAgentPersistenceToken } from "@autopr/backend/convex/lib/agentPersistence";
import type { RunOutcome } from "@autopr/backend/convex/lib/autopilot";
import { MAX_CREW_THREADS } from "@autopr/backend/convex/lib/pilot";
import { harnessConversationKey } from "@autopr/backend/convex/lib/threadMachine";
import { threadArtifactsDir } from "@autopr/shared/workspace-artifacts";
import { idempotencyKeys, runs, task, tasks } from "@trigger.dev/sdk";
import type { UIMessageChunk } from "ai";
import { Cause, Clock, Duration, Effect, Exit, Fiber, Option, Predicate, Schedule, Schema, Stream } from "effect";

import { makeAgentTurnDrive } from "#/lib/agent-drive";
import { agentRunIssueFromError } from "#/lib/agent-run-issue";
import { type AutopilotRunFinished, releaseAutopilotPublishAs } from "#/lib/autopilot-server";
import { triggerAutopilotAfterRun } from "#/lib/autopilot-trigger";
import { harnessRunMetrics } from "#/lib/harness-metrics";
import { renewing, routeMachineModels } from "#/lib/llm-lease-server";
import { harnessPromptText } from "#/lib/harness-prompt";
import { pilotBaseNote } from "#/lib/pilot-server";
import { triggerPilotWake } from "#/lib/pilot-trigger";
import { formatPullRequestCiContext } from "#/lib/pull-request-ci";
import { type SandboxGithubLogin, githubTurnContext, holdGithubLogin, signInSandboxToGithub, signOutSandboxFromGithub } from "#/lib/sandbox-github-signin-server";
import { ServerRuntime, type ServerServices } from "#/lib/server-runtime";
import {
  AGENT_IDEMPOTENCY_KEY_TTL,
  AGENT_TASK_ID,
  agentRunTags,
  type AgentPromptFile,
  type AgentTaskOptions,
  type AgentTaskPayload,
} from "#/lib/trigger-agent-contract";
import { AgentConvex, type AgentConvexError, PersistenceGrantInvalid } from "#/trigger/convex";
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
  function* <E, R>(options: AgentTaskOptions, run: AgentRunAttempt, turn: Effect.Effect<HarnessOutcome | "handed-over", E, R>) {
    yield* AgentUIStream.use((stream) => stream.append({ type: "start", messageId: options.assistantMessageId }));
    return yield* Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      let streamed = false;
      const finished = yield* Effect.exit(restore(Effect.gen(function* () {
        const outcome = yield* turn;
        streamed = true;
        if (outcome === "handed-over") return;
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

const registerMcp = (options: AgentTaskOptions, session: SandboxSession, url: string) =>
  registerAutoprMcp(session, url).pipe(
    Effect.flatMap((token) => Effect.promise(() => hashAgentPersistenceToken(token))),
    Effect.flatMap((mcpTokenHash) => AgentConvex.use((convex) =>
      convex.action(api.threads.registerMcpTokenFromAgent, { ...grantArgs(options), mcpTokenHash }))),
    Effect.catch((error) => Effect.logWarning("Could not give the harness Autopr's tools", error)),
  );

const holdModelLease = (options: AgentTaskOptions, llmTokenHash: string) =>
  AgentConvex.use((convex) => convex.action(api.llmLeases.holdFromAgent, { ...grantArgs(options), llmTokenHash }));

const releaseModelLease = (options: AgentTaskOptions) =>
  AgentConvex.use((convex) => convex.action(api.llmLeases.releaseFromAgent, grantArgs(options))).pipe(
    Effect.map(Option.some),
    Effect.catch((error) => Effect.as(Effect.logWarning("Could not release the machine's model lease", error), Option.none())),
  );

const postPrompt = Effect.fn("postHarnessPrompt")(function* (
  payload: AgentTaskPayload,
  runId: string,
  sandboxId: string,
  github: string,
  active: { conversationId?: string | undefined },
) {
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
  const [machine, llmTokenHash] = yield* Effect.all([
    prepareTurnMachine(session, { threadId: options.threadId, label: prompt.text }, drive.load),
    routeMachineModels(session, options.llmUrl).pipe(
      Effect.tap((tokenHash) => holdModelLease(options, tokenHash)),
      Effect.tap(() => options.mcpUrl ? registerMcp(options, session, options.mcpUrl) : Effect.void),
    ),
  ], { concurrency: "unbounded" });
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
      options.pilot
        ? pilotInstructions({ role: options.pilot.role, name: options.pilot.name, threadId: options.threadId, maxCrewThreads: MAX_CREW_THREADS })
        : undefined,
      options.historyNote,
      options.machineContext,
      github,
      options.pullRequestCi ? formatPullRequestCiContext(options.pullRequestCi) : undefined,
      pilotNote,
      options.pilot?.roster,
    ],
    machine,
    artifactsDir: `${options.sandboxWorkDir}/${threadArtifactsDir(options.threadId)}`,
  });
  const posted = yield* Effect.uninterruptible(Effect.gen(function* () {
    const accepted = yield* promptHarness(sandboxId, { ...options.harness, prompt: text, conversationId: options.conversationId });
    active.conversationId = accepted.conversationId;
    yield* convex.action(api.threads.recordHarnessPromptFromAgent, {
      ...grantArgs(options),
      runId,
      promptId: accepted.promptId,
      conversationId: accepted.conversationId,
      conversationKey: harnessConversationKey(options.harness.provider, sandboxId),
    }).pipe(Effect.onError(() => stopHarness(sandboxId, accepted.conversationId)));
    return accepted;
  }));
  return {
    promptId: posted.promptId,
    conversationId: posted.conversationId,
    llmTokenHash,
    saveDrive: machine.drive ? drive.save(machine.drive) : Effect.succeed(true),
  };
});

const stopHarness = (sandboxId: string, conversationId: string | undefined) => conversationId
  ? interruptHarness(sandboxId, conversationId).pipe(
      Effect.catch((error) => Effect.logWarning("Could not stop the agent in the sandbox", error)),
    )
  : Effect.void;

const PERSIST_EVERY = Duration.seconds(5);
const HAND_OVER_AFTER = Duration.minutes(50);

type PipedTurn =
  | { readonly status: "settled"; readonly turn: HarnessTurn; readonly outcome: HarnessOutcome }
  | { readonly status: "unsettled"; readonly turn: HarnessTurn };

const pipeHarnessTurn = Effect.fn("pipeHarnessTurn")(function* (options: AgentTaskOptions, sandboxId: string, promptId: string, handOverAt: number) {
  const convex = yield* AgentConvex;
  const turn = new HarnessTurn();
  const emitted: EmittedParts = new Map();
  let version = 0;
  let saved = 0;
  const persist = Effect.suspend(() => {
    const current = version;
    if (current === saved) return Effect.void;
    return convex.action(api.messages.patchAssistantFromAgent, {
      ...grantArgs(options),
      parts: harnessMessageParts(turn.parts()),
      metadata: { run: { startedAt: options.startedAt } },
    }).pipe(Effect.tap(() => Effect.sync(() => {
      saved = current;
    })));
  }).pipe(
    Effect.catch((error) => Effect.logWarning("Could not save the turn's progress", error)),
    Effect.uninterruptible,
  );
  const saving = yield* Effect.forkScoped(Effect.repeat(Effect.andThen(Effect.sleep(PERSIST_EVERY), persist), Schedule.forever));
  const chunks = harnessEvents(sandboxId, promptId).pipe(
    Stream.interruptWhen(Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sleep(Duration.millis(Math.max(0, handOverAt - now))))),
    Stream.flatMap((line): Stream.Stream<UIMessageChunk> => {
      if (!turn.apply(line)) return Stream.empty;
      version += 1;
      return Stream.fromIterable(harnessChunks(turn.parts(), emitted));
    }),
  );
  const readable = Stream.toReadableStreamWith(chunks, yield* Effect.context<BoatApi>());
  yield* AgentUIStream.use((stream) => stream.pipe(readable));
  yield* Fiber.interrupt(saving);
  const outcome = turn.outcome ?? harnessOutcome((yield* harnessPromptStatus(sandboxId, promptId)).status);
  if (!outcome) return { status: "unsettled", turn } satisfies PipedTurn;
  yield* AgentUIStream.use((stream) => Effect.forEach(harnessChunks(turn.parts(true), emitted), (chunk) => stream.append(chunk), { discard: true }));
  return { status: "settled", turn, outcome } satisfies PipedTurn;
});

const handOverTurn = Effect.fn("handOverTurn")(function* (
  payload: AgentTaskPayload,
  runId: string,
  resume: NonNullable<AgentTaskPayload["resume"]>,
  recovery: boolean,
): Effect.fn.Return<"handed-over", HarnessTurnFailed | AgentConvexError | PersistenceGrantInvalid, AgentConvex> {
  const { options } = payload;
  const next = yield* Effect.tryPromise({
    try: async (): Promise<{ id: string }> => tasks.trigger<typeof agentTask>(AGENT_TASK_ID, { ...payload, resume }, {
      idempotencyKey: await idempotencyKeys.create(["agent-handover", runId], { scope: "global" }),
      idempotencyKeyTTL: AGENT_IDEMPOTENCY_KEY_TTL,
      tags: agentRunTags(options),
      metadata: { projectId: options.projectId, threadId: options.threadId, assistantMessageId: options.assistantMessageId },
    }),
    catch: (cause) => new HarnessTurnFailed({ message: `Could not hand the running turn to a new worker: ${cause instanceof Error ? cause.message : String(cause)}` }),
  });
  const moved = yield* AgentConvex.use((convex) =>
    convex.action(api.threads.handOverRunFromAgent, { ...grantArgs(options), fromRunId: runId, toRunId: next.id, recovery })).pipe(
    Effect.catchTag("PersistenceGrantInvalid", () => Effect.succeed(true)),
  );
  if (!moved) {
    yield* Effect.tryPromise(() => runs.cancel(next.id)).pipe(Effect.ignore);
    return yield* new HarnessTurnFailed({ message: "The agent kept running in its machine, but Autopr lost track of it after several worker restarts." });
  }
  yield* Effect.logInfo("Handed the running turn to a new worker").pipe(Effect.annotateLogs({ from: runId, to: next.id, recovery }));
  return "handed-over" as const;
});

const resumeHarnessTurn = Effect.fn("resumeHarnessTurn")(function* (options: AgentTaskOptions, sandboxId: string) {
  const drive = yield* makeAgentTurnDrive(grantArgs(options));
  const attached = yield* Effect.option(Effect.gen(function* () {
    const session = yield* Sandboxes.use((sandboxes) => sandboxes.session({
      cacheKey: options.sandboxCacheKey,
      sandboxId,
      workDir: options.sandboxWorkDir,
    }));
    return yield* attachDrive(session, yield* drive.load);
  }).pipe(Effect.tapError((error) => Effect.logWarning("Could not reattach Drive; this turn's Drive changes will not be saved", error))));
  return Option.match(attached, { onNone: () => Effect.succeed(true), onSome: drive.save });
});

export const streamHarnessTurn = Effect.fn("streamHarnessTurn")(function* (payload: AgentTaskPayload, runId: string) {
  const { options } = payload;
  const convex = yield* AgentConvex;
  const sandboxId = options.sandboxId;
  if (!sandboxId) return yield* new HarnessTurnFailed({ message: "This thread has no machine to run on." });
  const handOverAt = (yield* Clock.currentTimeMillis) + Duration.toMillis(HAND_OVER_AFTER);
  const active = { conversationId: payload.resume?.conversationId };
  let renewal: Fiber.Fiber<unknown, unknown> | undefined;
  const endModelLease = Effect.suspend(() => renewal ? Fiber.interrupt(renewal) : Effect.void).pipe(
    Effect.andThen(releaseModelLease(options)),
  );
  const [started, piped] = yield* Effect.gen(function* () {
    yield* convex.action(api.threads.markTaskTurnStartedFromAgent, { ...grantArgs(options), runId, sandboxId });
    const github = githubTurnContext(yield* signInForTurn({ sandboxId, holder: runId, userId: options.userId }));
    const started = payload.resume
      ? { ...payload.resume, saveDrive: yield* resumeHarnessTurn(options, sandboxId) }
      : yield* postPrompt(payload, runId, sandboxId, github, active);
    const { llmTokenHash } = started;
    if (llmTokenHash) {
      if (payload.resume) yield* holdModelLease(options, llmTokenHash);
      renewal = yield* renewing(holdModelLease(options, llmTokenHash));
    }
    const resume = {
      promptId: started.promptId,
      ...(started.conversationId ? { conversationId: started.conversationId } : {}),
      ...(llmTokenHash ? { llmTokenHash } : {}),
    };
    const piped = yield* pipeHarnessTurn(options, sandboxId, started.promptId, handOverAt).pipe(
      Effect.catchIf(
        (error) => !(error instanceof HarnessTurnFailed) && !isAbortError(error),
        (error) => Effect.logWarning("The worker lost the running turn; handing it to a new worker", error).pipe(
          Effect.andThen(handOverTurn(payload, runId, resume, true)),
        ),
      ),
      Effect.flatMap((result) => result !== "handed-over" && result.status === "unsettled"
        ? handOverTurn(payload, runId, resume, false)
        : Effect.succeed(result)),
    );
    return [started, piped] as const;
  }).pipe(Effect.onError((cause) => Cause.squash(cause) instanceof PersistenceGrantInvalid
    ? Effect.void
    : Effect.andThen(stopHarness(sandboxId, active.conversationId), endModelLease)));
  if (piped === "handed-over") return piped;
  const { turn, outcome } = piped;
  const usage = yield* endModelLease;
  const completedAt = yield* Clock.currentTimeMillis;
  const metadata = {
    run: {
      startedAt: options.startedAt,
      completedAt,
      durationSeconds: Math.max(0, Math.round((completedAt - options.startedAt) / 1_000)),
    },
  };
  const parts = harnessMessageParts(turn.parts(true));
  yield* convex.action(api.messages.patchAssistantFromAgent, {
    ...grantArgs(options),
    parts,
    metadata,
    metrics: harnessRunMetrics(options, parts, completedAt - options.startedAt, Option.getOrUndefined(usage)),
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
